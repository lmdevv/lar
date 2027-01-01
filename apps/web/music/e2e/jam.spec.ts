import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";
import type { Browser, Page } from "@playwright/test";

import { FIRST_SONG, SECOND_SONG, startMediaService, writeMusicLibrary } from "./media-service";
import type { MediaService } from "./media-service";
import { NO_STACK, createPerson, reachableStack, scanResult, signIn, signInClient } from "./people";
import type { Person } from "./people";
import type { StackEnv } from "./stack-env";

const stack = await reachableStack();

test.skip(stack === null, NO_STACK);

test.describe.configure({ mode: "serial" });

declare global {
  interface Window {
    musicJamMedia?: Set<HTMLMediaElement>;
    musicRefusedPlays?: number;
  }
}

/** Collects every media element the page plays, for `audioAt`. */
const watchMedia = async (page: Page): Promise<void> => {
  await page.addInitScript({
    content: `
      window.musicJamMedia = new Set();
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () {
        window.musicJamMedia.add(this);
        return play.call(this);
      };
    `,
  });
};

/** How long each of the fixture album's two songs lasts. */
const SONG_SECONDS = 6;

/**
 * How long the page's audio has played, in seconds, and when, on the machine's clock; 0 while
 * nothing plays. Gapless songs share one media timeline, so the value runs on from one to the next.
 */
const audioAt = (page: Page): Promise<{ readonly seconds: number; readonly at: number }> =>
  page.evaluate(() => ({
    seconds: Math.max(
      0,
      ...[...(window.musicJamMedia ?? [])].map((media) => (media.paused ? 0 : media.currentTime)),
    ),
    at: Date.now(),
  }));

/** The fixture song the page's player bar names, or null while it names neither. */
const barSong = async (page: Page): Promise<string | null> => {
  const player = page.getByRole("region", { name: "Player" });

  const named = await Promise.all(
    [FIRST_SONG, SECOND_SONG].map(async (title) =>
      (await player.getByRole("button", { name: title, exact: true }).count()) > 0 ? title : null,
    ),
  );

  return named.find((title) => title !== null) ?? null;
};

/**
 * How far apart two pages play within the song both name, in seconds, as of the same moment.
 * Infinity while they name different songs or either plays nothing. Whole songs are left out, since
 * a page that joined later has fewer songs on its timeline.
 */
const apart = async (one: Page, other: Page): Promise<number> => {
  const [a, b, song, otherSong] = await Promise.all([
    audioAt(one),
    audioAt(other),
    barSong(one),
    barSong(other),
  ]);

  if (song === null || song !== otherSong) return Number.POSITIVE_INFINITY;

  if (a.seconds === 0 || b.seconds === 0) return Number.POSITIVE_INFINITY;

  const into = (b.seconds % SONG_SECONDS) + (a.at - b.at) / 1000;

  return Math.abs((a.seconds % SONG_SECONDS) - into);
};

/**
 * Refuses the page's playback until the person taps or types in it, as Chromium's
 * `--autoplay-policy=document-user-activation-required` does, with the same error, and counts
 * the refusals in `musicRefusedPlays`. The flag itself holds nothing back under Playwright here:
 * the music client's pages come up as if tapped. Add it before `watchMedia`.
 */
const blockAutoplay = async (page: Page): Promise<void> => {
  await page.addInitScript({
    content: `
      window.musicRefusedPlays = 0;
      let tapped = false;
      for (const type of ["pointerdown", "keydown"]) {
        addEventListener(type, (event) => { if (event.isTrusted) tapped = true; }, true);
      }
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () {
        if (tapped) return play.call(this);
        window.musicRefusedPlays += 1;
        return Promise.reject(new DOMException("play() needs a user gesture", "NotAllowedError"));
      };
    `,
  });
};

/** How many times the page asked to play and was refused, with every media element held back. */
const refusedPlays = (page: Page): Promise<number> =>
  page.evaluate(() => {
    const media = [...(window.musicJamMedia ?? [])];
    const held = media.length > 0 && media.every((element) => element.paused);

    return held ? (window.musicRefusedPlays ?? 0) : 0;
  });

let media: MediaService | undefined;

let album = "";

/**
 * Queues `length` songs of the fixture album, its two in turn, as `person`'s own queue, which a
 * Jam they start from it takes on.
 */
const queueAlbum = async (stackEnv: StackEnv, person: Person, length: number): Promise<void> => {
  const platform = await signInClient(stackEnv, person);

  try {
    const albums = await platform.music.albums.list({
      paginationOpts: { numItems: 100, cursor: null },
    });

    const found = albums.page.find((card) => card.title === album);

    if (found === undefined) throw new Error(`no album ${album}`);

    const tracks = await platform.music.albums.tracks({
      albumId: found.id,
      paginationOpts: { numItems: 100, cursor: null },
    });

    const [first, second] = tracks.page;

    if (first === undefined || second === undefined) throw new Error("the album has two songs");

    await platform.music.queue.play({
      trackIds: Array.from({ length }, (_, at) => (at % 2 === 0 ? first.id : second.id)),
    });
  } finally {
    await platform.dispose();
  }
};

test.beforeAll(async () => {
  if (stack === null) return;

  const library = await writeMusicLibrary(undefined, true);

  album = library.album;
  media = await startMediaService(stack, library.root);

  const admin = await createPerson(stack, "jam-admin", "admin");
  const platform = await signInClient(stack, admin);

  try {
    const { libraryId } = await platform.core.libraries.create({
      name: `Jam music ${admin.username}`,
      kind: "music",
      folders: [library.root],
    });

    await platform.core.permissions.grants.set({
      resource: { type: "library", id: libraryId },
      principal: { kind: "household" },
      level: "view",
    });

    await expect
      .poll(async () => scanResult((await platform.core.libraries.get({ libraryId })).scan), {
        timeout: 60_000,
      })
      .toBe("succeeded");
  } finally {
    await platform.dispose();
  }
});

test.afterAll(async () => {
  await media?.stop();
});

/** A page of its own for `person`, signed in, that records what it plays. */
const pageFor = async (browser: Browser, baseURL: string | undefined, person: Person) => {
  const context = await browser.newContext(baseURL === undefined ? {} : { baseURL });
  const page = await context.newPage();

  await watchMedia(page);
  await signIn(page, person);

  return { page, close: () => context.close() };
};

/** Plays the fixture album from its first song, then starts a Jam from it and answers its link. */
const startJam = async (page: Page): Promise<string> => {
  await page.goto("/music/albums");
  await page.getByRole("link", { name: album }).first().click();
  await page
    .getByRole("main")
    .getByRole("row", { name: new RegExp(FIRST_SONG, "u") })
    .dblclick();

  return startJamFromPlayer(page);
};

/** Starts a Jam from the song the page's player shows, with its queue, and answers its link. */
const startJamFromPlayer = async (page: Page): Promise<string> => {
  await expect(page.getByRole("region", { name: "Player" }).getByText(FIRST_SONG)).toBeVisible();

  await page.getByRole("button", { name: "Queue", exact: true }).click();
  await page
    .getByRole("complementary", { name: "Queue" })
    .getByRole("button", { name: "Start a Jam" })
    .click();

  const panel = page.getByRole("dialog", { name: "Start a Jam" });

  await panel.getByRole("button", { name: "Start a Jam" }).click();

  const link = page.getByRole("dialog", { name: "Your Jam" }).getByTestId("jam-link");

  await expect(link).toHaveValue(/\/music\/jam#mt_/u);

  const value = await link.inputValue();

  // The panel is modal: the player bar behind it answers only once it closes.
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Your Jam" })).toHaveCount(0);

  return value;
};

/** The host's Jam panel, opened from the Jam band. */
const openJam = async (page: Page) => {
  await page.getByRole("status", { name: "Jam" }).getByRole("button", { name: "Manage" }).click();

  return page.getByRole("dialog", { name: "Your Jam" });
};

test("a kid can pause and skip a hidden song in a Jam with shared controls", async ({
  browser,
  baseURL,
}) => {
  if (stack === null) return;

  const [admin, hostPerson] = await Promise.all([
    createPerson(stack, "jam-kid-admin", "admin"),
    createPerson(stack, "jam-kid-host", "member"),
  ]);

  const kidPerson = { username: `jam-kid-${randomUUID().slice(0, 8)}`, password: randomUUID() };
  const adminPlatform = await signInClient(stack, admin);

  try {
    const { userId } = await adminPlatform.core.accounts.users.create(kidPerson);

    await adminPlatform.core.restrictions.set({
      userId,
      restrictions: {
        maxMovieAge: null,
        hideUnrated: false,
        hideExplicitMusic: true,
        libraries: null,
      },
    });
  } finally {
    await adminPlatform.dispose();
  }

  await queueAlbum(stack, hostPerson, 2);

  const host = await pageFor(browser, baseURL, hostPerson);
  const kid = await pageFor(browser, baseURL, kidPerson);

  try {
    await host.page.goto("/music/");

    const link = await startJamFromPlayer(host.page);
    const panel = await openJam(host.page);
    const control = panel.getByRole("switch", { name: "People can play, pause, skip, and seek" });

    await control.click();
    await expect(control).toBeChecked();
    await host.page.keyboard.press("Escape");
    await kid.page.goto(link);

    const kidPlayer = kid.page.getByRole("region", { name: "Player" });
    const hostPlayer = host.page.getByRole("region", { name: "Player" });

    await expect(kidPlayer.getByText("Hidden song", { exact: true })).toBeVisible();
    await expect(kidPlayer.getByText(FIRST_SONG)).toHaveCount(0);
    await kidPlayer.getByRole("button", { name: "Queue", exact: true }).click();
    await expect(kid.page.getByRole("complementary", { name: "Queue" })).toContainText(SECOND_SONG);
    await kidPlayer.getByRole("button", { name: "Play", exact: true }).click();
    await expect(kidPlayer.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
    await kidPlayer.getByRole("button", { name: "Pause", exact: true }).click();
    await expect(hostPlayer.getByRole("button", { name: "Play", exact: true })).toBeVisible();
    await kidPlayer.getByRole("button", { name: "Next", exact: true }).click();
    await expect(kidPlayer.getByText(SECOND_SONG, { exact: true })).toBeVisible();
  } finally {
    await Promise.all([host.close(), kid.close()]);
  }
});

test("two members join a Jam by its link, play in step, add, reorder, and move on together", async ({
  browser,
  baseURL,
}) => {
  if (stack === null) return;

  const [hostPerson, aikoPerson, mateoPerson] = await Promise.all([
    createPerson(stack, "lucia", "member"),
    createPerson(stack, "aiko", "member"),
    createPerson(stack, "mateo", "member"),
  ]);

  const host = await pageFor(browser, baseURL, hostPerson);
  const aiko = await pageFor(browser, baseURL, aikoPerson);
  const mateo = await pageFor(browser, baseURL, mateoPerson);

  try {
    const link = await startJam(host.page);

    // Members follow while they join, so the session pauses first: queue changes land before
    // the songs, six seconds each, move on.
    const hostPlayer = host.page.getByRole("region", { name: "Player" });

    await hostPlayer.getByRole("button", { name: "Pause", exact: true }).click();

    await Promise.all(
      [aiko, mateo].map(async (member) => {
        await member.page.goto(link);
        await expect(member.page.getByRole("status", { name: "Jam" })).toContainText(
          `${hostPerson.username}'s Jam`,
        );
        await expect(
          member.page.getByRole("region", { name: "Player" }).getByText(FIRST_SONG),
        ).toBeVisible();
      }),
    );

    const panel = await openJam(host.page);

    await expect(panel.getByRole("list", { name: "People in the Jam" })).toContainText(
      aikoPerson.username,
    );

    // The host lets people add; Aiko queues the first song again, after the second.
    await panel.getByRole("switch", { name: "People can add songs" }).click();
    await host.page.keyboard.press("Escape");

    await aiko.page.getByRole("link", { name: "Albums" }).first().click();
    await aiko.page.getByRole("link", { name: album }).first().click();
    await aiko.page
      .getByRole("button", { name: `More actions for ${FIRST_SONG}` })
      .first()
      .click();
    await aiko.page.getByRole("menuitem", { name: "Add to queue" }).click();
    await expect(aiko.page.getByText(`Added ${FIRST_SONG} to the queue`)).toBeVisible();

    const hostQueue = host.page.getByRole("complementary", { name: "Queue" });

    await expect(hostQueue.getByText(`Added by ${aikoPerson.username}`)).toBeVisible();

    // The host moves Aiko's entry to the front: every member sees the new order.
    await hostQueue.getByRole("button", { name: `Move ${FIRST_SONG}`, exact: true }).focus();
    await host.page.keyboard.press("ArrowUp");

    await mateo.page.getByRole("button", { name: "Queue", exact: true }).click();

    // The panel's first row is the song playing; what plays next follows it.
    const mateoNext = (at: number) =>
      mateo.page
        .getByRole("complementary", { name: "Queue" })
        .getByTestId("queue-row")
        .nth(at + 1);

    await expect(mateoNext(0)).toContainText(FIRST_SONG);
    await expect(mateoNext(0)).toContainText(`Added by ${aikoPerson.username}`);
    await expect(mateoNext(1)).toContainText(SECOND_SONG);

    // Played on, every member hears the song in step and moves on to the queued one together.
    await hostPlayer.getByRole("button", { name: "Play", exact: true }).click();

    await Promise.all(
      [aiko, mateo].map((member) =>
        expect
          .poll(async () => (await audioAt(member.page)).seconds, { timeout: 30_000 })
          .toBeGreaterThan(1),
      ),
    );

    await expect.poll(() => apart(aiko.page, mateo.page), { timeout: 15_000 }).toBeLessThan(0.25);
    await expect.poll(() => apart(host.page, aiko.page), { timeout: 15_000 }).toBeLessThan(0.25);

    // Aiko's song plays now: only the second song is still to come.
    await expect(mateoNext(0)).toContainText(SECOND_SONG, { timeout: 30_000 });

    await Promise.all(
      [host, aiko, mateo].map((member) =>
        expect
          .poll(async () => (await audioAt(member.page)).seconds, { timeout: 30_000 })
          .toBeGreaterThan(0.5),
      ),
    );

    await expect.poll(() => apart(aiko.page, mateo.page), { timeout: 15_000 }).toBeLessThan(0.25);

    // Paused, the host plays a song from the album now: it plays for everyone, as old jams' host
    // played a list.
    await hostPlayer.getByRole("button", { name: "Pause", exact: true }).click();
    await Promise.all(
      [aiko, mateo].map((member) =>
        expect.poll(async () => (await audioAt(member.page)).seconds, { timeout: 15_000 }).toBe(0),
      ),
    );
    await host.page
      .getByRole("main")
      .getByRole("row", { name: new RegExp(SECOND_SONG, "u") })
      .dblclick();
    await Promise.all(
      [host, aiko, mateo].map((member) =>
        expect
          .poll(async () => (await audioAt(member.page)).seconds, { timeout: 30_000 })
          .toBeGreaterThan(0.5),
      ),
    );
  } finally {
    await Promise.all([host.close(), aiko.close(), mateo.close()]);
  }
});

test("a member without control whose browser blocks autoplay joins a playing Jam, taps Play, and hears it in step", async ({
  browser,
  baseURL,
}) => {
  if (stack === null) return;

  const [hostPerson, guestPerson] = await Promise.all([
    createPerson(stack, "playing", "member"),
    createPerson(stack, "tapper", "member"),
  ]);

  // Two minutes of six-second songs, so the Jam still plays when the member taps.
  await queueAlbum(stack, hostPerson, 20);

  const host = await pageFor(browser, baseURL, hostPerson);

  try {
    const guest = await pageFor(browser, baseURL, guestPerson);

    try {
      await host.page.goto("/music/");

      const link = await startJamFromPlayer(host.page);
      const hostPlayer = host.page.getByRole("region", { name: "Player" });

      await hostPlayer.getByRole("button", { name: "Play", exact: true }).click();
      await expect
        .poll(async () => (await audioAt(host.page)).seconds, { timeout: 30_000 })
        .toBeGreaterThan(0.5);

      // The member opens the link in a fresh tab, which has had no tap: its player waits for one.
      const tab = await guest.page.context().newPage();

      await guest.page.close();
      await blockAutoplay(tab);
      await watchMedia(tab);
      await tab.goto(link);
      await expect(tab.getByRole("status", { name: "Jam" })).toContainText(
        `${hostPerson.username}'s Jam`,
      );

      // The browser refused the song's start, and the follower's own try to play it after.
      await expect.poll(() => refusedPlays(tab), { timeout: 30_000 }).toBeGreaterThanOrEqual(2);

      const guestPlayer = tab.getByRole("region", { name: "Player" });

      await guestPlayer.getByRole("button", { name: "Play", exact: true }).click();
      await expect
        .poll(async () => (await audioAt(tab)).seconds, { timeout: 15_000 })
        .toBeGreaterThan(0.5);
      await expect.poll(() => apart(host.page, tab), { timeout: 15_000 }).toBeLessThan(0.25);
      // The tap played only the member's own player: the Jam played on for the host throughout.
      await expect(hostPlayer.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
      await expect(guestPlayer.getByText("The host controls playback in this Jam")).toHaveCount(0);

      const other = await host.page.context().newPage();

      await watchMedia(other);
      await other.goto("/music/");
      await expect(other.getByRole("status", { name: "Jam" })).toBeVisible();

      const controls = other.getByRole("region", { name: "Player" });

      await controls.getByRole("button", { name: "Pause", exact: true }).click();
      await expect(hostPlayer.getByRole("button", { name: "Play", exact: true })).toBeVisible();
      await controls.getByRole("button", { name: "Play", exact: true }).click();
      await expect(hostPlayer.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
      expect((await audioAt(other)).seconds).toBe(0);

      await host.page.close();
      await expect
        .poll(async () => (await audioAt(other)).seconds, { timeout: 30_000 })
        .toBeGreaterThan(0.5);
    } finally {
      await guest.close();
    }
  } finally {
    await host.close();
  }
});

test("an approval Jam holds a member until the host lets her in, and refuses her adds while adding is off", async ({
  browser,
  baseURL,
}) => {
  if (stack === null) return;

  const [hostPerson, guestPerson] = await Promise.all([
    createPerson(stack, "host", "member"),
    createPerson(stack, "waiting", "member"),
  ]);

  const host = await pageFor(browser, baseURL, hostPerson);
  const guest = await pageFor(browser, baseURL, guestPerson);

  try {
    const link = await startJam(host.page);
    const panel = await openJam(host.page);

    await panel.getByRole("radio", { name: "You approve" }).click();

    await guest.page.goto(link);
    await expect(guest.page.getByRole("status", { name: "Jam" })).toContainText(
      `Waiting to join ${hostPerson.username}'s Jam`,
    );

    const waiting = panel.getByRole("list", { name: "Waiting to join" });

    await expect(waiting).toContainText(guestPerson.username);
    await waiting.getByRole("button", { name: "Let in" }).click();

    await expect(guest.page.getByRole("status", { name: "Jam" })).toContainText(
      `${hostPerson.username}'s Jam`,
    );

    await guest.page.getByRole("link", { name: "Albums" }).first().click();
    await guest.page.getByRole("link", { name: album }).first().click();
    await guest.page
      .getByRole("button", { name: `More actions for ${SECOND_SONG}` })
      .first()
      .click();
    await guest.page.getByRole("menuitem", { name: "Add to queue" }).click();
    await expect(
      guest.page.getByText("The host turned off adding songs in this Jam"),
    ).toBeVisible();
  } finally {
    await Promise.all([host.close(), guest.close()]);
  }
});

test("a locked Jam turns a new member away", async ({ browser, baseURL }) => {
  if (stack === null) return;

  const [hostPerson, guestPerson] = await Promise.all([
    createPerson(stack, "locker", "member"),
    createPerson(stack, "late", "member"),
  ]);

  const host = await pageFor(browser, baseURL, hostPerson);
  const guest = await pageFor(browser, baseURL, guestPerson);

  try {
    const link = await startJam(host.page);
    const panel = await openJam(host.page);

    await panel.getByRole("radio", { name: "Locked" }).click();
    await guest.page.goto(link);
    await expect(guest.page.getByRole("heading", { name: "This Jam is locked" })).toBeVisible();
    await expect(guest.page.getByRole("status", { name: "Jam" })).toHaveCount(0);
  } finally {
    await Promise.all([host.close(), guest.close()]);
  }
});

test("a Jam started from a long queue holds all of it, page after page, and a member takes out their own at its end", async ({
  browser,
  baseURL,
}) => {
  if (stack === null) return;

  const [hostPerson, aikoPerson] = await Promise.all([
    createPerson(stack, "long", "member"),
    createPerson(stack, "aiko", "member"),
  ]);

  // The host's own queue: 300 songs, more than two of the core's pages of a Jam's queue for a
  // person in no group, which hold 140 entries each.
  await queueAlbum(stack, hostPerson, 300);

  const host = await pageFor(browser, baseURL, hostPerson);
  const aiko = await pageFor(browser, baseURL, aikoPerson);

  try {
    // Starting the Jam fills it with the 299 songs after the first, a call's worth at a time.
    await host.page.goto("/music/");

    const link = await startJamFromPlayer(host.page);
    const panel = await openJam(host.page);

    await panel.getByRole("switch", { name: "People can add songs" }).click();
    await host.page.keyboard.press("Escape");

    await aiko.page.goto(link);
    await expect(aiko.page.getByRole("status", { name: "Jam" })).toContainText(
      `${hostPerson.username}'s Jam`,
    );

    await aiko.page.getByRole("button", { name: "Queue", exact: true }).click();

    const rows = aiko.page.getByRole("complementary", { name: "Queue" }).getByTestId("queue-row");

    // The song playing, then every song the host had queued after it.
    await expect(rows).toHaveCount(300, { timeout: 30_000 });

    await aiko.page.getByRole("link", { name: "Albums" }).first().click();
    await aiko.page.getByRole("link", { name: album }).first().click();
    await aiko.page
      .getByRole("button", { name: `More actions for ${FIRST_SONG}` })
      .first()
      .click();
    await aiko.page.getByRole("menuitem", { name: "Add to queue" }).click();
    await expect(aiko.page.getByText(`Added ${FIRST_SONG} to the queue`)).toBeVisible();
    await expect(rows).toHaveCount(301);

    const last = rows.last();

    await last.scrollIntoViewIfNeeded();
    await expect(last).toContainText(`Added by ${aikoPerson.username}`);
    await last.hover();
    await last.getByRole("button", { name: `Remove ${FIRST_SONG} from the queue` }).click();

    await expect(rows).toHaveCount(300);
    await expect(rows.last()).toContainText(`Added by ${hostPerson.username}`);
  } finally {
    await Promise.all([host.close(), aiko.close()]);
  }
});

test("a guest's sleep timer leaves quietly and a host's pauses the Jam", async ({
  browser,
  baseURL,
}) => {
  if (stack === null) return;
  const hostPerson = await createPerson(stack, "sleep-host", "member");
  const guestPerson = await createPerson(stack, "sleep-guest", "member");
  await queueAlbum(stack, hostPerson, 6);
  const host = await pageFor(browser, baseURL, hostPerson);
  const guest = await pageFor(browser, baseURL, guestPerson);
  const guestSdk = await signInClient(stack, guestPerson);
  const hostSdk = await signInClient(stack, hostPerson);

  const join = async () => {
    await guest.page.goto(link);
    await expect(guest.page.getByRole("status", { name: "Jam" })).toBeVisible();
    await expect.poll(async () => (await audioAt(guest.page)).seconds).toBeGreaterThan(0);
  };

  let link = "";

  try {
    await host.page.goto("/music/");
    link = await startJamFromPlayer(host.page);
    await host.page
      .getByRole("region", { name: "Player" })
      .getByRole("button", { name: "Play", exact: true })
      .click();
    await join();
    await guestSdk.music.sleep.set({ mode: "song" });
    await expect
      .poll(() => guestSdk.core.together.get({ domain: "music" }), { timeout: 10000 })
      .toBeNull();
    await expect.poll(async () => (await audioAt(guest.page)).seconds).toBe(0);
    await expect.poll(async () => (await audioAt(host.page)).seconds).toBeGreaterThan(0);
    await join();
    await hostSdk.music.sleep.set({ mode: "song" });
    await expect.poll(() => hostSdk.music.sleep.get({}), { timeout: 10000 }).toBeNull();
    await expect.poll(async () => (await audioAt(host.page)).seconds).toBe(0);
    await expect.poll(async () => (await audioAt(guest.page)).seconds).toBe(0);
    expect(await guestSdk.core.together.get({ domain: "music" })).toMatchObject({
      state: "joined",
      clock: { status: "paused" },
    });
  } finally {
    await guestSdk.dispose();
    await hostSdk.dispose();
    await guest.close();
    await host.close();
  }
});
