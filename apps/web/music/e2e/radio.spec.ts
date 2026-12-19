import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { audioSeconds, watchMedia } from "./audio";
import { FIRST_SONG, startRadioService, writeMusicLibrary } from "./media-service";
import type { MediaService } from "./media-service";
import {
  NO_STACK,
  addHouseholdLibrary,
  createPerson,
  reachableStack,
  signIn,
  signInClient,
} from "./people";

const stack = await reachableStack();

test.skip(stack === null, NO_STACK);

let media: MediaService | undefined;

let album = "";

test.beforeAll(async () => {
  if (stack === null) return;

  const library = await writeMusicLibrary(120);

  album = library.album;
  media = await startRadioService(stack, library.root);
  await addHouseholdLibrary(stack, library.root);
});

test.afterAll(async () => {
  await media?.stop();
});

const openRadio = async (page: Page) => {
  await page.getByRole("link", { name: "Radio", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Radio", level: 1 })).toBeVisible();
};

const playingStation = (page: Page) =>
  page.evaluate(() => {
    for (const audio of window.musicTestMedia ?? []) {
      if (audio.paused || audio.currentTime <= 0 || audio.currentSrc === "") continue;

      const url = new URL(audio.currentSrc);

      if (url.searchParams.has("ticket") && url.pathname.startsWith("/media/radio/"))
        return url.pathname;
    }

    return null;
  });

test("previewing and saving a station preserves the paused song and queue", async ({ page }) => {
  if (stack === null) return;
  const person = await createPerson(stack, "radio", "member");
  const platform = await signInClient(stack, person);

  try {
    await watchMedia(page);
    await signIn(page, person);
    await page.goto("/music/albums");
    await page.getByRole("link", { name: album }).first().click();
    await page
      .getByRole("main")
      .getByRole("row", { name: new RegExp(FIRST_SONG, "u") })
      .dblclick();
    await expect.poll(() => audioSeconds(page), { timeout: 30_000 }).toBeGreaterThan(2);
    const queue = await platform.music.queue.get({});
    expect(queue.count).toBeGreaterThan(1);

    await openRadio(page);
    const search = page.getByLabel("Search stations", { exact: true });
    await search.fill("Aurora");
    await search.press("Enter");
    const preview = page.getByRole("button", { name: "Preview Aurora FM" });
    await expect(preview).toBeVisible();
    const player = page.getByRole("region", { name: "Player" });
    const seek = player.getByRole("slider", { name: "Seek" });
    const position = Number(await seek.inputValue());
    expect(position).toBeGreaterThan(1500);
    await preview.click();
    await expect.poll(() => playingStation(page), { timeout: 30_000 }).toMatch(/\/stream$/u);
    await expect(player).toContainText("Aurora FM");
    await expect(player).toContainText(/live/iu);
    await expect(player).toContainText("Night Lights");
    await expect(seek).toHaveCount(0);
    await expect(player.getByRole("button", { name: /Shuffle|Repeat|Next|Previous/u })).toHaveCount(
      0,
    );
    expect(await platform.music.radio.recent({})).toEqual([]);

    await page.getByRole("button", { name: "Save Aurora FM" }).click();
    const recent = () => platform.music.radio.recent({});
    await expect.poll(recent).toMatchObject([{ name: "Aurora FM", shared: false }]);
    const [saved] = await recent();

    if (saved === undefined) throw new Error("No saved radio station");
    await expect
      .poll(() => playingStation(page), { timeout: 30_000 })
      .toBe(`/media/radio/${saved.id}/stream`);
    await expect(player).toContainText("Night Lights");
    await page.getByRole("button", { name: "Favorite Aurora FM", exact: true }).first().click();
    await expect.poll(recent).toMatchObject([{ favorite: true }]);
    await page.keyboard.press("Space");
    await expect.poll(() => audioSeconds(page)).toBe(0);
    await page.keyboard.press("Space");
    await expect
      .poll(() => playingStation(page), { timeout: 30_000 })
      .toBe(`/media/radio/${saved.id}/stream`);

    await player.getByRole("button", { name: "Return to queue" }).click();
    await expect(player.getByText(FIRST_SONG)).toBeVisible();
    await expect(player.getByRole("button", { name: "Play", exact: true })).toBeVisible();
    await expect
      .poll(async () => Math.abs(Number(await seek.inputValue()) - position))
      .toBeLessThan(1500);
    expect(await audioSeconds(page)).toBe(0);
    expect(await platform.music.queue.get({})).toEqual(queue);
    expect(
      (await platform.music.history.list({ paginationOpts: { numItems: 10, cursor: null } })).page,
    ).toEqual([]);
    await player.getByRole("button", { name: "Play", exact: true }).click();
    await expect.poll(() => audioSeconds(page)).toBeGreaterThan(0);
    await expect.poll(async () => Number(await seek.inputValue())).toBeGreaterThan(position);
  } finally {
    await platform.dispose();
  }
});

test("a listener adds a playlist URL, renames the station, plays it and removes it", async ({
  page,
}) => {
  if (stack === null) return;
  await watchMedia(page);
  await signIn(page, await createPerson(stack, "playlist-radio", "member"));
  await page.goto("/music/");
  await openRadio(page);
  await page.getByRole("button", { name: "Add station" }).click();
  await page.getByLabel("Station name").fill("My station");
  await page.getByLabel("Stream URL").fill("http://station.test/aurora.m3u");
  await page.getByRole("button", { name: "Save station" }).click();
  await page.getByRole("button", { name: "Edit My station" }).click();
  await page.getByLabel("Station name").fill("My mix");
  await page.getByRole("button", { name: "Save station" }).click();
  await page.getByRole("button", { name: "Play My mix" }).click();
  await expect.poll(() => playingStation(page), { timeout: 30_000 }).toMatch(/\/stream$/u);
  const player = page.getByRole("region", { name: "Player" });
  await expect(player).toContainText("Night Lights");
  await player.getByRole("button", { name: "Return to queue" }).click();
  await page.getByRole("button", { name: "Remove My mix" }).first().click();
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(page.getByRole("button", { name: "Play My mix" })).toHaveCount(0);
});

test("a household listener can retry a repaired station but loses access when sharing ends", async ({
  page,
}) => {
  if (stack === null) return;
  const owner = await signInClient(stack, await createPerson(stack, "host-radio", "member"));
  const name = `Household ${randomUUID().slice(0, 8)}`;

  try {
    const station = await owner.music.radio.create({
      name,
      url: "http://station.test/offline",
      shared: true,
    });

    await watchMedia(page);
    await signIn(page, await createPerson(stack, "listener-radio", "member"));
    await page.goto("/music/");
    await openRadio(page);
    const play = page.getByRole("button", { name: `Play ${name}` });
    await expect(play).toBeVisible();
    await expect(page.getByRole("button", { name: `Edit ${name}` })).toHaveCount(0);
    await expect(page.getByRole("button", { name: `Remove ${name}` })).toHaveCount(0);
    await play.click();

    const retry = page
      .getByRole("region", { name: "Player" })
      .getByRole("button", { name: "Retry" });

    await expect(retry).toBeVisible({ timeout: 30_000 });
    await owner.music.radio.update({ ...station, url: "http://station.test/aurora.pls" });
    await retry.click();
    await expect
      .poll(() => playingStation(page), { timeout: 30_000 })
      .toBe(`/media/radio/${station.stationId}/stream`);
    await owner.music.radio.share({ ...station, access: "private" });
    await expect(play).toHaveCount(0);
    await expect.poll(() => audioSeconds(page), { timeout: 30_000 }).toBe(0);
  } finally {
    await owner.dispose();
  }
});

test("restricted accounts cannot add arbitrary stations", async ({ page }) => {
  if (stack === null) return;
  const admin = await signInClient(stack, await createPerson(stack, "radio-admin", "admin"));
  const kid = { username: `radio-kid-${randomUUID().slice(0, 8)}`, password: randomUUID() };

  try {
    const { userId } = await admin.core.accounts.users.create(kid);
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
    await admin.dispose();
  }

  await signIn(page, kid);
  await page.goto("/music/");
  await openRadio(page);
  await expect(page.getByRole("button", { name: "Add station" })).toHaveCount(0);
  await expect(page.getByLabel("Stream URL")).toHaveCount(0);
});

test("keyboard navigation, custom artwork and household access follow the station", async ({
  page,
}) => {
  if (stack === null) return;
  const person = await createPerson(stack, "station-owner", "member");
  const listener = await signInClient(stack, await createPerson(stack, "station-editor", "member"));
  const name = "Studio " + randomUUID().slice(0, 8);

  const visible = async () => {
    const rows = await listener.music.radio.list({
      paginationOpts: { numItems: 100, cursor: null },
    });

    return rows.page.find((station) => station.name === name);
  };

  try {
    await signIn(page, person);
    await page.goto("/music/");
    await expect(page.getByRole("link", { name: "Radio", exact: true })).toBeVisible();
    await page.keyboard.press("g");
    await page.keyboard.press("i");
    await expect(page).toHaveURL(/\/music\/radio$/u);
    const add = page.getByRole("button", { name: "Add station" });
    await add.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Add station" });
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(add).toBeFocused();
    await add.click();
    await dialog.getByLabel("Station name").fill(name);
    await dialog.getByLabel("Stream URL").fill("http://station.test/aurora.pls");
    await dialog.getByLabel("Add artwork").setInputFiles({
      name: "cover.png",
      mimeType: "image/png",
      buffer: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgaFgBAAGsASk2W+l2AAAAAElFTkSuQmCC",
        "base64",
      ),
    });
    await expect(dialog.getByAltText("Station artwork")).toBeVisible();
    await dialog.getByRole("button", { name: "Save station" }).click();
    const play = page.getByRole("button", { name: "Play " + name });
    await expect(play.locator("img")).toHaveAttribute("src", /^data:image\/jpeg;base64,/u);
    expect(await visible()).toBeUndefined();

    const share = page.getByRole("button", { name: "Share " + name });
    await share.click();
    await page.getByRole("button", { name: "Household can listen" }).click();
    await expect.poll(visible).toMatchObject({ canEdit: false, shared: true });
    await share.click();
    await page.getByRole("button", { name: "Household can edit and remove" }).click();
    await expect.poll(visible).toMatchObject({ canEdit: true, shared: true });
    await share.click();
    await page.getByRole("button", { name: "Make private" }).click();
    await expect.poll(visible).toBeUndefined();

    await page.getByRole("button", { name: "Edit " + name }).click();
    await page.getByRole("button", { name: "Remove artwork" }).click();
    await page.getByRole("button", { name: "Save station" }).click();
    await expect(play.locator("img")).toHaveCount(0);
    await page.getByRole("radio", { name: "Favorites" }).click();
    await expect(play).toHaveCount(0);
    await page.getByRole("radio", { name: "All stations" }).click();
    await page.getByRole("button", { name: "Favorite " + name }).click();
    await expect(page.getByRole("button", { name: "Unfavorite " + name })).toBeVisible();
    await page.getByRole("radio", { name: "Favorites" }).click();
    await expect(play).toBeVisible();
    await play.click();
    const player = page.getByRole("region", { name: "Player" });
    await expect(player).toContainText("Night Lights", { timeout: 30_000 });
    await page.keyboard.press("d");
    await expect(page.getByRole("dialog", { name: "Play on" })).toHaveCount(0);
    await page.getByRole("radio", { name: "Recent" }).click();
    await expect(play).toBeVisible();
    await player.getByRole("button", { name: "Return to queue" }).click();
  } finally {
    await listener.dispose();
  }
});

test("a late preview respects pause and saving continues after leaving Radio", async ({ page }) => {
  if (stack === null) return;
  const person = await createPerson(stack, "radio-latency", "member");
  const platform = await signInClient(stack, person);

  const hold = async (action: "preview" | "save") => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    await page.route(
      "**/api/radio/directory/" + action,
      async (route) => {
        started.resolve();
        await release.promise;
        await route.continue();
      },
      { times: 1 },
    );

    return { started: started.promise, release: () => release.resolve() };
  };

  try {
    await watchMedia(page);
    await signIn(page, person);
    await page.goto("/music/albums");
    await page.getByRole("link", { name: album }).first().click();
    await page
      .getByRole("main")
      .getByRole("row", { name: new RegExp(FIRST_SONG, "u") })
      .dblclick();
    await expect.poll(() => audioSeconds(page), { timeout: 30_000 }).toBeGreaterThan(0);
    await openRadio(page);
    const player = page.getByRole("region", { name: "Player" });
    const query = page.getByLabel("Search stations", { exact: true });
    await query.fill("Aurora");
    await query.press("Enter");
    const preview = page.getByRole("button", { name: "Preview Aurora FM" });
    const pending = await hold("preview");
    await preview.click();
    await pending.started;
    await player.getByRole("button", { name: "Pause", exact: true }).click();
    pending.release();
    await expect(preview).toBeEnabled();
    await expect(player).toContainText(FIRST_SONG);
    await expect(player.getByRole("button", { name: "Play", exact: true })).toBeVisible();
    await preview.click();
    await expect(player).toContainText("Night Lights", { timeout: 30_000 });
    const saving = await hold("save");
    await page.getByRole("button", { name: "Save Aurora FM" }).click();
    await saving.started;
    await page.getByRole("link", { name: "Albums", exact: true }).first().click();
    await expect(page).toHaveURL(/\/music\/albums$/u);
    saving.release();
    await expect.poll(() => platform.music.radio.recent({})).toMatchObject([{ name: "Aurora FM" }]);
    await expect(player).not.toContainText("Preview");
    await expect(player).toContainText("Night Lights", { timeout: 30_000 });
    await player.getByRole("button", { name: "Return to queue" }).click();
    await expect(player).toContainText(FIRST_SONG);
  } finally {
    await platform.dispose();
  }
});
