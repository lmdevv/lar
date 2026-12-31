import { localDay } from "@lar-media/player/home-shelves";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { Schema } from "effect";

import { startMediaService, writeLibraryFolder } from "./media-service";
import type { FixtureSong, MediaService } from "./media-service";
import {
  NO_STACK,
  addManagedLibrary,
  createPerson,
  reachableStack,
  signIn,
  signInClient,
} from "./people";
import type { Person } from "./people";

const stack = await reachableStack();

test.skip(stack === null, NO_STACK);

test.describe.configure({ mode: "serial" });

const run = Date.now().toString(36);

/** Shares a genre and years with `SIMILAR`, whose songs its mix takes too. */
const ARTIST = `Nova ${run}`;

const SIMILAR = `Kindred ${run}`;

/** Has one song, with no genre or year for its mix to add others by. */
const SINGLE = `Lone ${run}`;

/** Has one song, marked explicit. */
const EXPLICIT = `Crude ${run}`;

const songsOf = (
  artist: string,
  count: number,
  tags: Pick<FixtureSong, "genre" | "year" | "explicit">,
): ReadonlyArray<FixtureSong> =>
  Array.from({ length: count }, (_, index) => ({
    title: `${artist} ${String(index + 1)}`,
    artist,
    albumArtist: artist,
    album: `${artist} album`,
    track: index + 1,
    seconds: 6,
    frequency: 300 + index * 20,
    ...tags,
  }));

type ArtistId = Awaited<ReturnType<PlatformSdk["music"]["artists"]["get"]>>["artist"]["id"];

let media: MediaService | undefined;

let listener: Person | undefined;

/** May play no explicit song, so none of `EXPLICIT`'s. */
let limited: Person | undefined;

test.beforeAll(async () => {
  if (stack === null) return;

  const tags = { genre: `Tones ${run}`, year: 1987 };

  const root = await writeLibraryFolder([
    ...songsOf(ARTIST, 4, tags),
    ...songsOf(SIMILAR, 4, tags),
    ...songsOf(SINGLE, 1, {}),
    ...songsOf(EXPLICIT, 1, { explicit: true }),
  ]);

  media = await startMediaService(stack, root);

  const { manager } = await addManagedLibrary(stack, root);

  listener = await createPerson(stack, "listener", "member");
  limited = await createPerson(stack, "limited", "member");

  const [admin, member] = await Promise.all([
    signInClient(stack, manager),
    signInClient(stack, limited),
  ]);

  try {
    const { userId } = await member.core.auth.sessions.current({});

    await admin.core.restrictions.set({
      userId,
      restrictions: {
        maxMovieAge: null,
        hideUnrated: false,
        hideExplicitMusic: true,
        libraries: null,
      },
    });
  } finally {
    await Promise.all([admin.dispose(), member.dispose()]);
  }
});

test.afterAll(async () => {
  await media?.stop();
});

const artistId = async (platform: PlatformSdk, name: string): Promise<ArtistId> => {
  const { artists } = await platform.music.library.search({ query: name });
  const found = artists.find((artist) => artist.name === name);

  if (found === undefined) throw new Error(`no artist ${name}`);

  return found.id;
};

/** The songs the artist's mix gives `platform`'s person today, in their order. */
const mixOf = async (platform: PlatformSdk, id: ArtistId): Promise<ReadonlyArray<string>> => {
  const { trackIds } = await platform.music.library.mix({
    kind: "artist",
    key: id,
    day: localDay(Date.now()),
  });

  return trackIds;
};

/** The queue's songs in play order, without autoplay's, and whether shuffle is on. */
const queueOf = async (platform: PlatformSdk) => {
  const [state, list] = await Promise.all([
    platform.music.queue.get({}),
    platform.music.queue.list({ paginationOpts: { numItems: 100, cursor: null } }),
  ]);

  return {
    trackIds: list.page.filter((entry) => !entry.autoplay).map((entry) => entry.track.id),
    shuffle: state.shuffle,
  };
};

const mixButton = (page: Page, artist: string) =>
  page.getByRole("main").getByRole("button", { name: `Play ${artist} mix`, exact: true });

const openMenu = (page: Page, artist: string) =>
  page
    .getByRole("main")
    .getByRole("button", { name: `More actions for ${artist}`, exact: true })
    .click();

const Frame = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.String,
    udfPath: Schema.optionalKey(Schema.String),
    modifications: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          type: Schema.String,
          queryId: Schema.optionalKey(Schema.Int),
          udfPath: Schema.optionalKey(Schema.String),
        }),
      ),
    ),
  }),
);

const parseFrame = Schema.decodeUnknownSync(Frame);

/**
 * Holds what the core sends `page` from its first answer to the query `udfPath` on, until `release`,
 * and counts the queues the page plays.
 */
const holdAnswers = async (page: Page, udfPath: string) => {
  const asked = new Set<number>();
  const held: Array<() => void> = [];
  let holding = true;
  let plays = 0;

  await page.routeWebSocket("**/sync", (socket) => {
    const upstream = socket.connectToServer();

    socket.onMessage((message) => {
      const frame = parseFrame(String(message));

      if (frame.type === "Mutation" && frame.udfPath === "music/queue:play") plays += 1;

      for (const added of frame.modifications ?? []) {
        if (added.udfPath === udfPath && added.queryId !== undefined) asked.add(added.queryId);
      }

      upstream.send(message);
    });

    upstream.onMessage((message) => {
      const answers = (parseFrame(String(message)).modifications ?? []).some(
        ({ queryId }) => queryId !== undefined && asked.has(queryId),
      );

      if (holding && (answers || held.length > 0)) held.push(() => socket.send(message));
      else socket.send(message);
    });
  });

  return {
    plays: () => plays,
    release: () => {
      holding = false;

      for (const send of held.splice(0)) send();
    },
  };
};

const playFromCommandMenu = async (page: Page, artist: string, id: ArtistId) => {
  await page.keyboard.press("ControlOrMeta+k");

  const dialog = page.getByRole("dialog", { name: "Command menu" });

  await dialog.getByRole("combobox").fill(artist);
  await dialog.locator(`[id="command-ar-${id}"]`).hover();
  await dialog.getByRole("button", { name: "Play mix", exact: true }).click();
};

test("the artist page plays the artist's mix from the keyboard, in the mix's order with shuffle off", async ({
  page,
}) => {
  if (stack === null || listener === undefined) return;

  const platform = await signInClient(stack, listener);

  try {
    const id = await artistId(platform, ARTIST);
    const mix = await mixOf(platform, id);

    // Both artists' songs, so it is more than the artist's own.
    expect(mix.length).toBeGreaterThan(4);
    // Shuffle on beforehand, which playing the mix turns off.
    await platform.music.queue.shuffle({ on: true });

    await signIn(page, listener);
    await page.goto(`/music/artists/${id}`);
    await mixButton(page, ARTIST).press("Enter");

    await expect
      .poll(() => queueOf(platform), { timeout: 30_000 })
      .toEqual({ trackIds: mix, shuffle: false });
    await expect(mixButton(page, ARTIST)).toBeFocused();
  } finally {
    await platform.dispose();
  }
});

test("on a phone, presses in the menu and header while a mix loads play it once", async ({
  page,
}) => {
  if (stack === null || listener === undefined) return;

  const platform = await signInClient(stack, listener);

  try {
    const id = await artistId(platform, ARTIST);
    const mixes = await holdAnswers(page, "music/library:mix");

    await platform.music.queue.clear({});
    await page.setViewportSize({ width: 390, height: 844 });
    await signIn(page, listener);
    await page.goto(`/music/artists/${id}`);

    const button = mixButton(page, ARTIST);
    const item = page.getByRole("menuitem", { name: "Play mix" });
    const loading = page.getByText(`Loading ${ARTIST} mix…`);

    await expect(button).toBeInViewport({ ratio: 1 });
    await openMenu(page, ARTIST);
    await item.click();
    await expect(loading).toBeVisible();
    await expect(button).toHaveAttribute("aria-busy", "true");

    await openMenu(page, ARTIST);
    await expect(item).toHaveAttribute("aria-busy", "true");
    await expect(item).toBeDisabled();
    await page.keyboard.press("Escape");
    await button.press("Enter");

    mixes.release();
    await expect
      .poll(async () => (await queueOf(platform)).trackIds, { timeout: 30_000 })
      .toEqual(await mixOf(platform, id));
    await expect(loading).toHaveCount(0);
    await expect(button).not.toHaveAttribute("aria-busy");
    expect(mixes.plays()).toBe(1);
  } finally {
    await platform.dispose();
  }
});

test("an artist's own menu and the command menu play the artist's mix", async ({ page }) => {
  if (stack === null || listener === undefined) return;

  const platform = await signInClient(stack, listener);

  try {
    const id = await artistId(platform, ARTIST);
    const mix = await mixOf(platform, id);

    const plays = () =>
      expect.poll(async () => (await queueOf(platform)).trackIds, { timeout: 30_000 }).toEqual(mix);

    const artists = await holdAnswers(page, "music/artists:get");

    await platform.music.queue.clear({});
    await signIn(page, listener);
    await page.goto(`/music/search?q=${encodeURIComponent(ARTIST)}`);
    await page
      .getByRole("main")
      .getByRole("link", { name: ARTIST, exact: true })
      .first()
      .click({ button: "right" });

    const item = page.getByRole("menuitem", { name: "Play mix" });

    // Whether the artist has a song to play is not known yet.
    await expect(item).toBeDisabled();
    artists.release();
    await item.click();
    await plays();

    await platform.music.queue.clear({});
    await playFromCommandMenu(page, ARTIST, id);
    await plays();
  } finally {
    await platform.dispose();
  }
});

test("another artist's mix cannot start while one loads", async ({ page }) => {
  if (stack === null || listener === undefined) return;

  const platform = await signInClient(stack, listener);

  try {
    const [id, other] = await Promise.all([
      artistId(platform, ARTIST),
      artistId(platform, SIMILAR),
    ]);

    const mixes = await holdAnswers(page, "music/library:mix");

    await signIn(page, listener);
    await page.goto(`/music/artists/${other}`);
    await expect(mixButton(page, SIMILAR)).toBeEnabled();
    await playFromCommandMenu(page, ARTIST, id);
    await expect(mixButton(page, SIMILAR)).toBeDisabled();

    mixes.release();
    await expect(mixButton(page, SIMILAR)).toBeEnabled();
  } finally {
    await platform.dispose();
  }
});

test("an artist with one song and none like it plays that song", async ({ page }) => {
  if (stack === null || listener === undefined) return;

  const platform = await signInClient(stack, listener);

  try {
    const id = await artistId(platform, SINGLE);
    const { topTracks } = await platform.music.artists.get({ artistId: id });

    await platform.music.queue.clear({});
    await signIn(page, listener);
    await page.goto(`/music/artists/${id}`);
    await mixButton(page, SINGLE).click();

    await expect(
      page.getByRole("region", { name: "Player" }).getByText(`${SINGLE} 1`, { exact: true }),
    ).toBeVisible();
    await expect
      .poll(async () => (await queueOf(platform)).trackIds, { timeout: 30_000 })
      .toEqual(topTracks.map((track) => track.id));
    await expect
      .poll(() => page.evaluate(() => document.activeElement === document.body))
      .toBe(true);
  } finally {
    await platform.dispose();
  }
});

test("an artist with no songs the person may play offers no mix", async ({ page }) => {
  if (stack === null || listener === undefined || limited === undefined) return;

  const platform = await signInClient(stack, listener);

  try {
    const id = await artistId(platform, EXPLICIT);

    await signIn(page, limited);
    await page.goto(`/music/artists/${id}`);
    await expect(mixButton(page, EXPLICIT)).toBeDisabled();
    await openMenu(page, EXPLICIT);
    await expect(page.getByRole("menuitem", { name: "Play mix" })).toBeDisabled();
  } finally {
    await platform.dispose();
  }
});
