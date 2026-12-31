import { localDay } from "@lar-media/player/home-shelves";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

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

const stack = await reachableStack();

test.skip(stack === null, NO_STACK);

test.describe.configure({ mode: "serial" });

const run = Date.now().toString(36);

/** A genre tag at its longest, 96 characters, unique to the run. */
const GENRE = `Endless ${run} `.padEnd(96, "tones ").slice(0, 95).concat("x");

const ALBUM = `Decades ${run}`;

/** An album of the same decade but not of the genre, so the two mixes differ. */
const SAME_DECADE = `Neighbor ${run}`;

/** `count` songs of `album` from the 1870s, tagged `genre` when it has one. */
const songsOf = (album: string, count: number, genre?: string): ReadonlyArray<FixtureSong> =>
  Array.from({ length: count }, (_, index) => {
    const song = {
      title: `${album} ${String(index + 1)}`,
      artist: `Mixers ${run}`,
      albumArtist: `Mixers ${run}`,
      album,
      track: index + 1,
      seconds: 6,
      frequency: 300 + index * 40,
      year: 1874,
    };

    return genre === undefined ? song : { ...song, genre };
  });

const songs = [...songsOf(ALBUM, 4, GENRE), ...songsOf(SAME_DECADE, 2)];

let media: MediaService | undefined;

test.beforeAll(async () => {
  if (stack === null) return;

  const root = await writeLibraryFolder(songs);

  media = await startMediaService(stack, root);
  await addManagedLibrary(stack, root);
});

test.afterAll(async () => {
  await media?.stop();
});

/** The queue's songs in play order, without autoplay's, and whether it shuffles. */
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

/**
 * Holds what the core sends `page` from its first read of `path` on, until released. `asked` counts
 * the frames that read `path`.
 */
const holdFrom = async (page: Page, path: string) => {
  const held: Array<() => void> = [];
  const sent: string[] = [];
  let holding = true;

  const asked = () => sent.filter((frame) => frame.includes(`"${path}"`)).length;

  await page.routeWebSocket("**/sync", (socket) => {
    const upstream = socket.connectToServer();

    socket.onMessage((message) => {
      sent.push(String(message));
      upstream.send(message);
    });

    upstream.onMessage((message) => {
      if (asked() > 0 && holding) held.push(() => socket.send(message));
      else socket.send(message);
    });
  });

  return {
    asked,
    release: () => {
      holding = false;

      for (const send of held.splice(0)) send();
    },
  };
};

test("Search shows a mix for each decade until a query, and plays one", async ({ page }) => {
  if (stack === null) return;

  const ana = await createPerson(stack, "ana", "member");
  const platform = await signInClient(stack, ana);

  try {
    const { trackIds } = await platform.music.library.mix({
      kind: "decade",
      key: "1870",
      day: localDay(Date.now()),
    });

    await platform.music.queue.shuffle({ on: true });
    await signIn(page, ana);
    await page.goto("/music/search");

    const decades = page.getByRole("region", { name: "Decades" });

    await decades.getByRole("button", { name: "Play 1870s mix" }).focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => queueOf(platform)).toEqual({ trackIds: [...trackIds], shuffle: false });

    await page.getByRole("searchbox", { name: "Search your library" }).fill(run);
    await expect(decades).toHaveCount(0);
  } finally {
    await platform.dispose();
  }
});

test("an album's menu plays its genre's mix once, however often it is pressed while songs load", async ({
  page,
}) => {
  if (stack === null) return;

  const ana = await createPerson(stack, "ana", "member");
  const platform = await signInClient(stack, ana);

  try {
    const mixes = await holdFrom(page, "music/library:mix");

    await page.setViewportSize({ width: 393, height: 852 });
    await signIn(page, ana);
    await page.goto("/music/albums");

    const card = page.getByRole("main").getByRole("link", { name: ALBUM });
    const item = page.getByRole("menuitem", { name: `${GENRE} mix` });
    const submenu = page.getByRole("menuitem", { name: "Play mix" });

    await card.click({ button: "right" });
    await submenu.click();
    await expect(page.getByRole("menuitem", { name: "1870s mix" })).toBeVisible();

    // The longest tag stays on one line inside the narrow screen.
    const box = await page.getByRole("menu").last().boundingBox();

    expect((box?.x ?? -1) >= 0 && (box?.x ?? 0) + (box?.width ?? 999) <= 393).toBe(true);
    expect((await item.boundingBox())?.height).toBeLessThan(40);

    await item.click();
    await expect.poll(mixes.asked).toBe(1);

    // The menu that played it is gone; its successor's items still do nothing.
    await expect(page.getByRole("menu")).toHaveCount(0);
    await card.click({ button: "right" });
    await submenu.click();
    await page.getByRole("menuitem", { name: "1870s mix" }).click();
    expect(mixes.asked()).toBe(1);

    mixes.release();
    await expect.poll(async () => (await queueOf(platform)).trackIds.length).toBe(4);
    expect(mixes.asked()).toBe(1);
  } finally {
    await platform.dispose();
  }
});

test("a menu low on the screen keeps every item in place when its album arrives", async ({
  page,
}) => {
  if (stack === null) return;

  const ana = await createPerson(stack, "ana", "member");
  const album = await holdFrom(page, "music/albums:get");

  await signIn(page, ana);
  await page.goto("/music/albums");

  const card = page.getByRole("main").getByRole("link", { name: ALBUM });

  await expect(card).toBeVisible();

  // As low as the card's own art reaches, which leaves the menu no room to grow down.
  const box = await card.boundingBox();
  const foot = (box?.y ?? 0) + (box?.height ?? 0);

  await page.setViewportSize({ width: 1280, height: Math.ceil(foot) });
  await card.click({ button: "right" });
  await expect.poll(album.asked).toBe(1);

  const submenu = page.getByRole("menuitem", { name: "Play mix" });

  await expect(submenu).toBeDisabled();

  const placed = () =>
    page
      .getByRole("menuitem")
      .evaluateAll((items) => items.map((item) => item.getBoundingClientRect().top));

  // The opening animation moves the items, so wait for two equal looks.
  await expect(async () => {
    const first = await placed();

    await page.waitForTimeout(100);
    expect(await placed()).toEqual(first);
  }).toPass();

  const before = await placed();

  album.release();
  await expect(submenu).toBeEnabled();
  await page.waitForTimeout(300);
  expect(await placed()).toEqual(before);
});

test("a search's results never wait for the decades", async ({ page }) => {
  if (stack === null) return;

  const ana = await createPerson(stack, "ana", "member");
  const decades = await holdFrom(page, "music/library:decades");

  await signIn(page, ana);
  await page.goto(`/music/search?q=${run}`);
  await expect(page.getByText(/^[\d,]+ RESULTS$/u)).toBeVisible();
  expect(decades.asked()).toBe(0);

  await page.goto("/music/albums");
  await expect(page.getByRole("main").getByRole("link", { name: ALBUM })).toBeVisible();
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 60_000);
  await page.keyboard.press("/");
  await expect(page.getByRole("searchbox", { name: "Search your library" })).toBeFocused();
  await page.clock.runFor(200);
  expect(decades.asked()).toBe(0);
  await page.clock.resume();
  await expect.poll(decades.asked).toBe(1);
});

test("an album's page plays its mixes from its foot and from its menu by keyboard", async ({
  page,
}) => {
  if (stack === null) return;

  const ana = await createPerson(stack, "ana", "member");
  const platform = await signInClient(stack, ana);

  try {
    await signIn(page, ana);
    await page.goto("/music/albums");
    await page.getByRole("main").getByRole("link", { name: ALBUM }).click();

    const mixes = page.getByRole("region", { name: "Mixes" });

    await expect(mixes.getByRole("button")).toHaveCount(2);
    await mixes.getByRole("button", { name: "Play 1870s mix" }).click();
    await expect.poll(async () => (await queueOf(platform)).trackIds.length).toBeGreaterThan(4);

    await platform.music.queue.shuffle({ on: true });
    await page.keyboard.press(".");
    await expect(page.getByRole("menuitem", { name: "Play next" })).toBeFocused();
    await page.keyboard.press("End");
    await expect(page.getByRole("menuitem", { name: "Play mix" })).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("End");
    await expect(page.getByRole("menuitem", { name: "1870s mix" })).toBeFocused();
    await page.keyboard.press("Enter");
    // Playing the mix turned shuffle off again.
    await expect.poll(async () => (await queueOf(platform)).shuffle).toBe(false);
  } finally {
    await platform.dispose();
  }
});
