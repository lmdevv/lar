import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

import { audioSeconds, watchMedia } from "./audio";
import { FIRST_SONG, SECOND_SONG, startRadioService, writeMusicLibrary } from "./media-service";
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

const stationAction = async (
  page: Page,
  name: string,
  action: "Edit station" | "Household access" | "Remove station",
) => {
  await page.getByRole("button", { name: "More actions for " + name }).click();
  await page.getByRole("menuitem", { name: action }).click();
};

const pauseCount = (page: Page): Promise<number> =>
  page.evaluate(() => window.musicTestPauseCount ?? 0);

const fullscreenActive = (page: Page): Promise<boolean> =>
  page.evaluate(() => document.fullscreenElement !== null);

const control = (view: Locator, name: string) => view.getByRole("button", { name, exact: true });

const expectShortcut = async (button: Locator, label: string, ...keys: string[]) => {
  await button.hover();
  const hint = button.page().locator('[role="tooltip"][data-open]').filter({ hasText: label });
  await expect(hint).toBeVisible();
  await expect(hint.locator("kbd > kbd")).toHaveText(keys);
};

const expectCenteredVolume = async (dialog: Locator) => {
  const pause = dialog.getByRole("button", { name: "Pause", exact: true });
  const volume = dialog.getByRole("group", { name: "Radio volume" });

  const [frame, button, controls] = await Promise.all([
    dialog.boundingBox(),
    pause.boundingBox(),
    volume.boundingBox(),
  ]);

  if (!frame || !button || !controls) throw new Error("Missing fullscreen radio controls");
  const center = frame.x + frame.width / 2;

  expect(Math.abs(button.x + button.width / 2 - center)).toBeLessThan(1);
  expect(Math.abs(controls.x + controls.width / 2 - center)).toBeLessThan(1);
  expect(controls.y).toBeGreaterThan(button.y + button.height);
  expect(controls.y + controls.height).toBeLessThanOrEqual(frame.y + frame.height);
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

const commandMenu = async (page: Page) => {
  await expect(page.getByRole("button", { name: "Open the command menu" })).toBeVisible({
    timeout: 15_000,
  });
  await page.keyboard.press("ControlOrMeta+k");
  const dialog = page.getByRole("dialog", { name: "Command menu" });
  const input = dialog.getByRole("combobox");
  await expect(input).toBeFocused();

  return { dialog, input };
};

test("the command menu keeps shortcuts behind the keyboard button and leaves Tab for focus", async ({
  page,
}) => {
  if (stack === null) return;
  const query = album.slice(-6);
  await signIn(page, await createPerson(stack, "command-keys", "member"));
  await page.goto("/music/");
  const { dialog, input } = await commandMenu(page);
  await input.fill(query);
  await expect(
    dialog.getByRole("option", { selected: true }).getByText(album, { exact: true }),
  ).toBeVisible();
  await expect(control(dialog, "Open")).toBeVisible();
  await expect(dialog.getByRole("heading")).toHaveCount(0);
  const shortcuts = dialog.getByRole("button", { name: /shortcuts/iu });
  await expect(shortcuts).toBeVisible();
  await input.press("Tab");
  await expect(input).not.toBeFocused();
  await expect(shortcuts).not.toHaveAttribute("aria-expanded", "true");
  await input.focus();
  await input.press("ControlOrMeta+/");
  await expect(shortcuts).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(shortcuts).not.toHaveAttribute("aria-expanded", "true");
  await expect(input).toHaveValue(query);
  await shortcuts.click();
  await expect(shortcuts).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("ControlOrMeta+/");
  await expect(shortcuts).not.toHaveAttribute("aria-expanded", "true");
  await input.fill("AC");
  await input.press("/");
  await expect(input).toHaveValue("AC/");
  await input.fill("Shuffle liked songs");
  await expect(dialog.getByRole("option")).toHaveCount(1);
  await expect(dialog.getByText("Shuffle liked songs", { exact: true })).toHaveCount(1);
  await expect(shortcuts).toHaveCount(0);
  await input.fill(query);
  const open = control(dialog, "Open");
  await expect(open).toBeVisible();
  await dialog.getByRole("option").first().hover();
  const button = await open.boundingBox();

  if (!button) throw new Error("Missing Open button");
  await page.mouse.move(button.x + button.width / 2, button.y + button.height / 2, { steps: 10 });
  await open.click();
  await expect(page.getByRole("heading", { name: album })).toBeVisible();
});

test("opening shortcuts with Tab and Enter lets the keyboard select Save", async ({ page }) => {
  if (stack === null) return;
  await signIn(page, await createPerson(stack, "command-save", "member"));
  await page.goto("/music/");
  const { dialog, input } = await commandMenu(page);
  await input.fill("Ambient");
  await expect(control(dialog, "Save")).toBeEnabled();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  const shortcuts = dialog.getByRole("button", { name: "Keyboard shortcuts" });
  await expect(shortcuts).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(shortcuts).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(control(dialog, "Favorite")).toBeVisible();
});

test("the command menu mixes playlists and stations and saves a preview once", async ({ page }) => {
  if (stack === null) return;
  const person = await createPerson(stack, "command-mix", "member");
  const platform = await signInClient(stack, person);

  try {
    await platform.music.playlists.create({ name: "Aurora", trackIds: [] });
    await watchMedia(page);
    await signIn(page, person);
    await page.goto("/music/");
    const { dialog, input } = await commandMenu(page);
    await input.fill("Ambient");
    await expect(dialog.getByRole("option").filter({ hasText: "Aurora FM" })).toBeVisible();
    await input.fill("Aurora");

    const playlist = dialog
      .getByRole("option")
      .filter({ has: page.getByText("Aurora", { exact: true }) });

    const station = dialog.getByRole("option").filter({ hasText: "Aurora FM" });
    await expect(playlist).toBeVisible();
    await expect(station).toBeVisible();
    await expect(playlist).toHaveAttribute("aria-selected", "true");
    await input.press("ArrowDown");
    await expect(station).toHaveAttribute("aria-selected", "true");
    await input.press("Enter");
    await expect.poll(() => playingStation(page), { timeout: 30_000 }).toMatch(/\/stream$/u);
    await expect(dialog).toBeVisible();
    await input.fill("Aurora FM");
    await expect(control(dialog, "Save")).toBeEnabled();
    await input.press("ControlOrMeta+Enter");
    await expect.poll(() => platform.music.radio.recent({})).toMatchObject([{ name: "Aurora FM" }]);
    await expect(control(dialog, "Favorite")).toBeVisible();
    await expect(station).toHaveCount(1);
    await control(dialog, "Favorite").click();
    await expect.poll(() => platform.music.radio.recent({})).toMatchObject([{ favorite: true }]);
    await input.clear();
    await expect(station).toHaveCount(1);
    await expect(station).toHaveAttribute("aria-selected", "true");
    await control(dialog, "Pause").click();
    await expect.poll(() => playingStation(page)).toBeNull();
  } finally {
    await platform.dispose();
  }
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
    await expect(page.getByRole("searchbox")).toHaveCount(0);
    await page.getByRole("link", { name: "Find stations" }).click();
    await expect(page.getByRole("radio", { name: "Radio" })).toBeChecked();
    await page.getByRole("button", { name: "Ambient" }).click();
    await expect(page.getByRole("searchbox", { name: "Search stations" })).toHaveValue("Ambient");
    const preview = page.getByRole("button", { name: "Preview Aurora FM" });
    await expect(preview).toBeVisible();
    const player = page.getByRole("region", { name: "Player" });
    const image = 'img[src^="data:image/"]';
    await preview.locator(image).evaluate((img: HTMLImageElement) => img.decode());
    const seek = player.getByRole("slider", { name: "Seek" });
    const position = Number(await seek.inputValue());
    expect(position).toBeGreaterThan(1500);
    await preview.click();
    await expect.poll(() => playingStation(page), { timeout: 30_000 }).toMatch(/\/stream$/u);
    await expect(player).toContainText("Aurora FM");
    await expect(player.locator(image)).toBeVisible();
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
    await expect(page.getByRole("heading", { name: "In your library" })).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Pause Aurora FM" }).locator(image),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Save Aurora FM" })).toHaveCount(0);
    await page.getByRole("button", { name: "Favorite Aurora FM", exact: true }).click();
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

test("browsing keeps radio playing until a song is played directly", async ({ page }) => {
  if (stack === null) return;
  await watchMedia(page);
  await signIn(page, await createPerson(stack, "radio-song", "member"));
  await page.goto("/music/radio");
  await page.getByRole("link", { name: "Find stations" }).click();
  await page.getByRole("button", { name: "Ambient" }).click();
  await page.getByRole("button", { name: "Preview Aurora FM" }).click();
  await expect.poll(() => playingStation(page), { timeout: 30_000 }).toMatch(/\/stream$/u);

  await page.getByRole("link", { name: "Albums", exact: true }).click();
  await page.getByRole("link", { name: album }).first().click();
  const row = page.getByRole("row", { name: new RegExp(SECOND_SONG, "u") });
  await row.hover();
  expect(await playingStation(page)).toMatch(/\/stream$/u);
  await row.getByRole("button", { name: "Play " + SECOND_SONG }).click();

  const player = page.getByRole("region", { name: "Player" });
  await expect(player).toContainText(SECOND_SONG);
  await expect(control(player, "Pause")).toBeVisible();
  await expect.poll(() => audioSeconds(page)).toBeGreaterThan(0);
  expect(await playingStation(page)).toBeNull();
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
  await stationAction(page, "My station", "Edit station");
  await page.getByLabel("Station name").fill("My mix");
  await page.getByRole("button", { name: "Save station" }).click();
  await page.getByRole("button", { name: "Play My mix" }).click();
  await expect.poll(() => playingStation(page), { timeout: 30_000 }).toMatch(/\/stream$/u);
  const player = page.getByRole("region", { name: "Player" });
  await expect(player).toContainText("Night Lights");
  await player.getByRole("button", { name: "Return to queue" }).click();
  await stationAction(page, "My mix", "Remove station");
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
    await expect(page.getByRole("button", { name: `More actions for ${name}` })).toHaveCount(0);
    await play.click();

    const retry = page
      .getByRole("region", { name: "Player" })
      .getByRole("button", { name: "Retry" });

    await expect(retry).toBeVisible({ timeout: 30_000 });
    await expectShortcut(retry, "Retry", "Space");
    await owner.music.radio.update({ ...station, url: "http://station.test/aurora.pls" });
    await retry.click();
    await expect
      .poll(() => playingStation(page), { timeout: 30_000 })
      .toBe(`/media/radio/${station.stationId}/stream`);

    const row = page
      .getByRole("region", { name: "Your stations" })
      .getByText(name, { exact: true });

    await expect(row).toBeVisible();
    await owner.music.radio.share({ ...station, access: "private" });
    await expect(row).toHaveCount(0);
    await expect.poll(() => audioSeconds(page), { timeout: 30_000 }).toBe(0);
  } finally {
    await owner.dispose();
  }
});

test("restricted accounts cannot add arbitrary stations", async ({ page }) => {
  if (stack === null) return;
  const admin = await signInClient(stack, await createPerson(stack, "radio-admin", "admin"));
  const shared = "Family radio " + randomUUID().slice(0, 8);
  const kid = { username: `radio-kid-${randomUUID().slice(0, 8)}`, password: randomUUID() };

  try {
    await admin.music.radio.create({ name: shared, url: "http://station.test/live", shared: true });
    const { userId } = await admin.core.accounts.users.create(kid);

    const restrict = (hideExplicitMusic: boolean) =>
      admin.core.restrictions.set({
        userId,
        restrictions: { maxMovieAge: 10, hideUnrated: false, hideExplicitMusic, libraries: null },
      });

    await restrict(false);
    await signIn(page, kid);
    await page.goto("/music/");
    await openRadio(page);
    await expect(page.getByRole("button", { name: "Add station" })).toHaveCount(0);
    await expect(page.getByLabel("Stream URL")).toHaveCount(0);
    await page.getByRole("link", { name: "Find stations" }).click();
    await expect(page.getByRole("searchbox", { name: "Search stations" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Explore stations" })).toHaveCount(0);

    const { dialog, input } = await commandMenu(page);
    await input.fill(shared);
    await expect(dialog.getByRole("option").getByText(shared, { exact: true })).toBeVisible();
    await restrict(true);
    await expect(dialog.getByText(/Nothing matches/iu)).toBeVisible();
    await input.fill("Aurora");
    await expect(dialog.getByText(/Nothing matches .*Aurora/iu)).toBeVisible();
    await expect(dialog.getByRole("option")).toHaveCount(0);
  } finally {
    await admin.dispose();
  }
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
    await page.keyboard.press("r");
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

    await expect(page.getByRole("button", { name: "Show list" })).toBeVisible();
    await expect(play.locator("img")).toBeVisible();
    await page.getByRole("button", { name: "Show list" }).click();
    await expect(page.getByRole("button", { name: "Show covers" })).toBeVisible();
    await page.getByRole("link", { name: "Albums", exact: true }).first().click();
    await expect(page).toHaveURL(/\/music\/albums$/u);
    await openRadio(page);
    await expect(page.getByRole("button", { name: "Show covers" })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("button", { name: "Show covers" })).toBeVisible();
    await page.getByRole("button", { name: "Show covers" }).click();
    await expect(page.getByRole("button", { name: "Show list" })).toBeVisible();
    const more = page.getByRole("button", { name: "More actions for " + name });
    await more.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menuitem", { name: "Edit station" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(more).toBeFocused();
    await stationAction(page, name, "Household access");
    await page.getByRole("button", { name: "Household can listen" }).click();
    await expect.poll(visible).toMatchObject({ canEdit: false, shared: true });
    await stationAction(page, name, "Household access");
    await page.getByRole("button", { name: "Household can edit and remove" }).click();
    await expect.poll(visible).toMatchObject({ canEdit: true, shared: true });
    await stationAction(page, name, "Household access");
    await page.getByRole("button", { name: "Make private" }).click();
    await expect.poll(visible).toBeUndefined();

    await stationAction(page, name, "Edit station");
    await page.getByRole("button", { name: "Remove artwork" }).click();
    await page.getByRole("button", { name: "Save station" }).click();
    await expect(play.locator("img")).toHaveCount(0);
    await page.getByRole("button", { name: "Show list" }).click();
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
    await expect(page.getByRole("button", { name: "Pause " + name })).toBeVisible();
    await player.getByRole("button", { name: "Return to queue" }).click();
  } finally {
    await listener.dispose();
  }
});

const hold = async (page: Page, action: "preview" | "save" | "search") => {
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

test("the command menu keeps a local selection when the directory responds late", async ({
  page,
}) => {
  if (stack === null) return;
  const person = await createPerson(stack, "command-delay", "member");
  const platform = await signInClient(stack, person);

  try {
    await platform.music.playlists.create({ name: "Aurora FM mix", trackIds: [] });
    await platform.music.playlists.create({ name: "Aurora FM nights", trackIds: [] });
  } finally {
    await platform.dispose();
  }

  await signIn(page, person);
  await page.goto("/music/");
  const { dialog, input } = await commandMenu(page);
  const pending = await hold(page, "search");

  try {
    await input.fill("Aurora FM");
    await expect(
      dialog.getByRole("option").filter({ hasText: /Aurora FM (mix|nights)/u }),
    ).toHaveCount(2);
    await pending.started;
    await input.press("ArrowDown");
    await expect(dialog.getByRole("option").nth(1)).toHaveAttribute("aria-selected", "true");
    const selected = dialog.getByRole("option", { selected: true });
    const title = await selected.getByText(/^Aurora FM (mix|nights)$/u).innerText();
    pending.release();
    await expect(
      dialog.getByRole("option").first().getByText("Aurora FM", { exact: true }),
    ).toBeVisible();
    await expect(selected).toContainText(title);
    await input.press("Enter");
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
  } finally {
    pending.release();
  }
});

test("a late preview respects pause and saving continues after leaving Search", async ({
  page,
}) => {
  if (stack === null) return;
  const person = await createPerson(stack, "radio-latency", "member");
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
    await expect.poll(() => audioSeconds(page), { timeout: 30_000 }).toBeGreaterThan(0);
    await page.getByRole("link", { name: "Search", exact: true }).click();
    const player = page.getByRole("region", { name: "Player" });
    await page.getByRole("searchbox", { name: "Search your library" }).fill("Aurora");
    await expect(page.getByRole("heading", { name: "Not in your library" })).toBeVisible();
    await page.getByRole("radio", { name: "Radio" }).click();
    await expect(page.getByRole("searchbox", { name: "Search stations" })).toHaveValue("Aurora");
    const preview = page.getByRole("button", { name: "Preview Aurora FM" });
    const pending = await hold(page, "preview");
    await preview.click();
    await pending.started;
    await player.getByRole("button", { name: "Pause", exact: true }).click();
    pending.release();
    await expect(preview).toBeEnabled();
    await expect(player).toContainText(FIRST_SONG);
    await expect(player.getByRole("button", { name: "Play", exact: true })).toBeVisible();
    await preview.click();
    await expect(player).toContainText("Night Lights", { timeout: 30_000 });
    await openRadio(page);
    const saving = await hold(page, "save");
    await player.getByRole("button", { name: "Save preview" }).click();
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

test("a delayed preview cannot replace a song selected from another page", async ({ page }) => {
  if (stack === null) return;
  await watchMedia(page);
  await signIn(page, await createPerson(stack, "radio-switch", "member"));
  await page.goto("/music/albums");

  const playSong = async (title: string) => {
    await page.getByRole("link", { name: album }).first().click();
    await page
      .getByRole("main")
      .getByRole("row", { name: new RegExp(title, "u") })
      .dblclick();
    await expect(page.getByRole("region", { name: "Player" })).toContainText(title);
    await expect.poll(() => audioSeconds(page), { timeout: 30000 }).toBeGreaterThan(0);
  };

  await playSong(FIRST_SONG);
  await openRadio(page);
  await page.getByRole("link", { name: "Find stations" }).click();
  await page.getByRole("searchbox", { name: "Search stations" }).fill("Aurora");
  const pending = await hold(page, "preview");
  await page.getByRole("button", { name: "Preview Aurora FM" }).click();
  await pending.started;
  await page.getByRole("link", { name: "Albums", exact: true }).first().click();
  await playSong(SECOND_SONG);
  await openRadio(page);
  await page.getByRole("link", { name: "Find stations" }).click();
  await page.getByRole("searchbox", { name: "Search stations" }).fill("Aurora");
  const preview = page.getByRole("button", { name: "Preview Aurora FM" });
  await expect(preview).toBeDisabled();
  pending.release();
  await expect(preview).toBeEnabled();
  const player = page.getByRole("region", { name: "Player" });
  await expect(player).toContainText(SECOND_SONG);
  await expect(player.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
  expect(await playingStation(page)).toBeNull();
});

test("radio tooltips teach the shortcuts for the active player", async ({ page }) => {
  if (stack === null) return;
  await signIn(page, await createPerson(stack, "radio-keys", "member"));
  await page.goto("/music/");
  await openRadio(page);
  await page.getByRole("link", { name: "Find stations" }).click();
  await page.getByRole("button", { name: "Ambient" }).click();
  await page.getByRole("button", { name: "Preview Aurora FM" }).click();

  const bar = page.getByRole("region", { name: "Player" });
  const dialog = page.getByRole("dialog", { name: "Radio Now Playing" });

  await expect(bar).toContainText("Night Lights", { timeout: 30_000 });
  await expectShortcut(control(bar, "Open Radio Now Playing"), "Radio Now Playing", "F");
  await expectShortcut(control(bar, "Night Lights"), "Radio Now Playing", "F");
  await expectShortcut(control(bar, "Full screen"), "Full screen", "F");
  await expectShortcut(control(bar, "Return to queue"), "Return to queue", "Shift", "Q");
  await expectShortcut(control(bar, "Save preview"), "Save station", "Shift", "S");
  await expectShortcut(control(bar, "Sleep timer"), "Sleep timer", "T");
  await expectShortcut(control(bar, "Mute"), "Mute", "M");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("m");
  await expect(control(bar, "Unmute")).toBeVisible();
  await page.keyboard.press("f");
  await expectShortcut(control(dialog, "Exit full screen"), "Exit full screen", "F");
  await expectShortcut(control(dialog, "Unmute"), "Unmute", "M");
  await page.keyboard.press("m");
  await expect(dialog.getByRole("slider", { name: "Volume" })).toHaveAttribute(
    "aria-valuenow",
    "0.95",
  );
  await expectShortcut(control(dialog, "Pause"), "Pause", "Space");
  await expectShortcut(control(dialog, "Sleep timer"), "Sleep timer", "T");
  await page.keyboard.press("t");
  const minutes = page.getByRole("spinbutton", { name: "Custom minutes" });
  await expect(minutes).toBeVisible();
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await minutes.focus();
  await page.keyboard.press("Shift+q");
  await page.keyboard.press("Shift+s");
  await expect(minutes).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(minutes).toBeHidden();
  await expectShortcut(control(dialog, "Save preview"), "Save station", "Shift", "S");
  await page.keyboard.press("Shift+s");
  await dialog.getByRole("img", { name: "Station saved" }).hover();
  await expect(
    page.locator('[role="tooltip"][data-open]').filter({ hasText: "Station saved" }),
  ).toBeVisible();

  const leave = control(dialog, "Return to queue");
  await expectShortcut(leave, "Return to queue", "Shift", "Q");
  await expect(leave).toHaveText("");
  const exit = await control(dialog, "Exit full screen").boundingBox();
  const queue = await leave.boundingBox();

  if (!exit || !queue) throw new Error("Missing radio navigation");
  expect(queue.y).toBeCloseTo(exit.y);
  expect(queue.x + queue.width + exit.x).toBeCloseTo(await dialog.evaluate((el) => el.clientWidth));
  await page.keyboard.press("Shift+q");
  await expect(dialog).toBeHidden();
  await expect(control(bar, "Return to queue")).toBeHidden();
  await expect.poll(() => fullscreenActive(page)).toBe(false);
});

test("Radio Now Playing stays in the tab, keeps playing, and returns to the restored queue", async ({
  page,
}) => {
  if (stack === null) return;
  const person = await createPerson(stack, "radio-fullscreen", "member");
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
    const player = page.getByRole("region", { name: "Player" });
    const seek = player.getByRole("slider", { name: "Seek" });

    await openRadio(page);
    await page.getByRole("link", { name: "Find stations" }).click();
    await page.getByRole("button", { name: "Ambient" }).click();
    const preview = page.getByRole("button", { name: "Preview Aurora FM" });
    await expect(preview).toBeVisible();
    const position = Number(await seek.inputValue());
    expect(position).toBeGreaterThan(1500);
    await preview.click();
    await expect.poll(() => playingStation(page), { timeout: 30_000 }).toMatch(/\/stream$/u);
    await expect(player).toContainText("Night Lights", { timeout: 30_000 });
    await expect.poll(() => audioSeconds(page), { timeout: 30_000 }).toBeGreaterThan(0.5);

    const beforeOpenPauses = await pauseCount(page);
    const beforeOpenSeconds = await audioSeconds(page);

    await player.getByRole("button", { name: "Full screen" }).click();
    const dialog = page.getByRole("dialog", { name: "Radio Now Playing" });
    const image = 'img[src^="data:image/"]';

    await expect(dialog).toBeVisible();
    expect(await fullscreenActive(page)).toBe(false);
    await expect(dialog).toContainText("Aurora FM");
    await expect(dialog).toContainText("Night Lights");
    await expect(dialog).toContainText(/live/iu);
    await expect(dialog).toContainText("Preview");
    await expect(dialog.locator(image)).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Save preview" })).toBeVisible();
    const volume = dialog.getByRole("slider", { name: "Volume" });
    await expect(volume).toBeVisible();
    await expectCenteredVolume(dialog);
    await page.keyboard.press("ArrowDown");
    await expect(volume).toHaveAttribute("aria-valuenow", "0.95");
    await expect(dialog.getByRole("slider", { name: "Seek" })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: /Shuffle|Repeat|Next|Previous/u })).toHaveCount(
      0,
    );
    await expect.poll(() => audioSeconds(page)).toBeGreaterThan(beforeOpenSeconds);
    expect(await pauseCount(page)).toBe(beforeOpenPauses);

    const sleepTrigger = dialog.getByRole("button", { name: "Sleep timer" });
    await sleepTrigger.click();
    await expect(page.getByRole("button", { name: "15 minutes" })).toBeVisible();
    await sleepTrigger.click();
    await expect(page.getByRole("button", { name: "15 minutes" })).toBeHidden();

    await page.keyboard.press("Space");
    await expect(dialog.getByRole("button", { name: "Play", exact: true })).toBeVisible();
    await expect.poll(() => audioSeconds(page)).toBe(0);
    await page.keyboard.press("Space");
    await expect(dialog.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
    await expect.poll(() => playingStation(page), { timeout: 30_000 }).toMatch(/\/stream$/u);
    await expect.poll(() => audioSeconds(page), { timeout: 30_000 }).toBeGreaterThan(0.3);

    const beforeClosePauses = await pauseCount(page);
    const beforeCloseSeconds = await audioSeconds(page);

    await dialog.getByRole("button", { name: "Exit full screen" }).click();
    await expect(dialog).toBeHidden();
    await expect.poll(() => fullscreenActive(page)).toBe(false);
    await expect.poll(() => audioSeconds(page)).toBeGreaterThan(beforeCloseSeconds);
    expect(await pauseCount(page)).toBe(beforeClosePauses);

    await page.keyboard.press("f");
    await expect(dialog).toBeVisible();
    expect(await fullscreenActive(page)).toBe(false);
    await page.keyboard.press("f");
    await expect(dialog).toBeHidden();

    await player.getByRole("button", { name: "Night Lights" }).click();
    await expect(dialog).toBeVisible();
    expect(await fullscreenActive(page)).toBe(false);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect.poll(() => audioSeconds(page)).toBeGreaterThan(beforeCloseSeconds);
    expect(await pauseCount(page)).toBe(beforeClosePauses);

    await player.getByRole("button", { name: "Open Radio Now Playing" }).click();
    await expect(dialog).toBeVisible();
    expect(await fullscreenActive(page)).toBe(false);
    await page.keyboard.press("g");
    await page.keyboard.press("b");
    await expect(page).toHaveURL(/\/music\/albums$/u);
    await expect(dialog).toBeHidden();
    await expect(player).toContainText("Night Lights");

    await page.keyboard.press("f");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Save preview" }).click();
    await expect.poll(() => platform.music.radio.recent({})).toMatchObject([{ name: "Aurora FM" }]);
    await expect(dialog.getByRole("img", { name: "Station saved" })).toBeVisible();
    await expect(dialog).not.toContainText("Preview");
    await expect(dialog.getByRole("button", { name: "Save preview" })).toHaveCount(0);
    await expect(dialog).toContainText("Night Lights", { timeout: 30_000 });
    await expectCenteredVolume(dialog);
    await expect(volume).toHaveAttribute("aria-valuenow", "0.95");

    await dialog.getByRole("button", { name: "Return to queue" }).click();
    await expect(dialog).toBeHidden();
    await expect.poll(() => fullscreenActive(page)).toBe(false);
    await expect(player.getByText(FIRST_SONG)).toBeVisible();
    await expect(player.getByRole("button", { name: "Play", exact: true })).toBeVisible();
    await expect
      .poll(async () => Math.abs(Number(await seek.inputValue()) - position))
      .toBeLessThan(1500);
    expect(await audioSeconds(page)).toBe(0);
    expect(await platform.music.queue.get({})).toEqual(queue);

    await page.keyboard.press("f");
    const song = page.getByRole("dialog", { name: "Now Playing", exact: true });
    await expect(song).toBeVisible();
    await page.keyboard.press("f");
    await expect(song).toBeHidden();

    await player.getByRole("button", { name: "Play", exact: true }).click();
    await expect.poll(() => audioSeconds(page)).toBeGreaterThan(0);
    await expect.poll(async () => Number(await seek.inputValue())).toBeGreaterThan(position);
  } finally {
    await platform.dispose();
  }
});
