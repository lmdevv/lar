import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

import { audioSeconds, watchMedia } from "./audio";
import { startMediaService, writeSongs } from "./media-service";
import type { MediaService } from "./media-service";
import { NO_STACK, addHouseholdLibrary, createPerson, reachableStack, signIn } from "./people";
import type { Person } from "./people";

const stack = await reachableStack();

test.skip(stack === null, NO_STACK);

test.describe.configure({ mode: "serial" });

/** The album's first song, with a lyrics file beside it. */
const SUNG = "Sung Tone";

/** The album's second song: by an unknown artist, which lyrics are never looked up for. */
const QUIET = "Quiet Tone";

/** The album's last song, by an unknown artist too. */
const LAST = "Last Tone";

let media: MediaService | undefined;

let person: Person | undefined;

let album = "";

let artist = "";

test.beforeAll(async () => {
  if (stack === null) return;

  const root = mkdtempSync(join(tmpdir(), "music-e2e-"));

  album = `Shortcut Tones ${root.slice(-6)}`;
  artist = `Shortcut Ensemble ${root.slice(-6)}`;
  // Long songs, so one keeps playing through each test.
  await writeSongs(
    root,
    [SUNG, QUIET, LAST].map((title, index) => ({
      title,
      artist: index === 0 ? artist : "Unknown Artist",
      albumArtist: artist,
      album,
      track: index + 1,
      seconds: 120,
      frequency: 330 + index * 110,
    })),
  );
  writeFileSync(
    join(root, artist, album, `01 ${SUNG}.lrc`),
    "[00:00.50]First line\n[00:40.00]Second line\n[01:20.00]Third line\n",
  );
  media = await startMediaService(stack, root);
  await addHouseholdLibrary(stack, root);
  person = await createPerson(stack, "keys", "member");
});

test.afterAll(async () => {
  await media?.stop();
});

const nowPlaying = (page: Page): Locator => page.getByRole("dialog", { name: "Now Playing" });

const playerBar = (page: Page): Locator => page.getByRole("region", { name: "Player" });

/** The player bar's button that names the song it plays. */
const songButton = (player: Locator, title: string): Locator =>
  player.getByRole("button", { name: title, exact: true });

const shuffleButton = (player: Locator): Locator =>
  player.getByRole("button", { name: "Shuffle", exact: true });

/** Leaves nothing focused, as a pointer click does, so a key reaches the page's shortcuts. */
const blur = (page: Page): Promise<void> =>
  page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });

/** Signs in and opens the album, with nothing playing and nothing focused. */
const openAlbum = async (page: Page): Promise<void> => {
  if (person === undefined) throw new Error("No person to sign in as.");

  await watchMedia(page);
  await signIn(page, person);
  await page.goto("/music/albums");
  await page.getByRole("link", { name: album }).first().click();
  await expect(page.getByRole("heading", { name: album, level: 1 })).toBeVisible();
  await blur(page);
};

/** Signs in, plays the album's first song, and returns the player bar. */
const playFirstSong = async (page: Page): Promise<Locator> => {
  await openAlbum(page);
  await page
    .getByRole("main")
    .getByRole("row", { name: new RegExp(SUNG, "u") })
    .dblclick();

  const player = playerBar(page);

  await expect(player.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
  await expect.poll(() => audioSeconds(page), { timeout: 30_000 }).toBeGreaterThan(0.5);
  await blur(page);

  return player;
};

/** Presses each key of a sequence, such as G then H. */
const pressSequence = async (page: Page, first: string, second: string): Promise<void> => {
  await page.keyboard.press(first);
  await page.keyboard.press(second);
};

test("F opens Now Playing, Q the queue, and L the lyrics, which L leaves for where it was", async ({
  page,
}) => {
  if (stack === null) return;

  const player = await playFirstSong(page);
  const view = nowPlaying(page);
  const panel = page.getByRole("complementary", { name: "Queue" });
  const lyrics = view.getByRole("region", { name: "Lyrics" });
  const upNext = view.getByRole("heading", { name: "Up next" });

  await page.keyboard.press("f");
  await expect(view).toBeVisible();
  await page.keyboard.press("f");
  await expect(view).toBeHidden();
  // One Escape closes Now Playing that its key opened, as it closes one a click opened.
  await page.keyboard.press("f");
  await expect(view).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(view).toBeHidden();

  // On a desktop, Q opens the queue beside the page and closes it.
  await page.keyboard.press("q");
  await expect(panel).toBeVisible();
  await expect(player.getByRole("button", { name: "Queue", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.keyboard.press("q");
  await expect(panel).toBeHidden();

  // In Now Playing, Q shows its queue.
  await page.keyboard.press("f");
  await page.keyboard.press("q");
  await expect(upNext).toBeVisible();
  await expect(view.getByRole("button", { name: "Hide queue" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  // L shows the lyrics, and L again goes back to the queue.
  await page.keyboard.press("l");
  await expect(lyrics).toBeVisible();
  await expect(lyrics.getByText("First line").first()).toBeVisible();
  await page.keyboard.press("l");
  await expect(upNext).toBeVisible();
  await expect(lyrics).toBeHidden();

  await page.keyboard.press("q");
  await expect(view.getByRole("button", { name: "Queue", exact: true })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  await page.keyboard.press("f");
  await expect(view).toBeHidden();

  // From the page, L opens Now Playing on the lyrics, and L again closes it.
  await page.keyboard.press("l");
  await expect(lyrics).toBeVisible();
  await page.keyboard.press("l");
  await expect(view).toBeHidden();
});

test("G L opens Liked songs and no lyrics; L does nothing on a song without lyrics", async ({
  page,
}) => {
  if (stack === null) return;

  const player = await playFirstSong(page);
  const view = nowPlaying(page);
  const lyrics = view.getByRole("region", { name: "Lyrics" });

  // The song has lyrics, so a stray L would open them.
  await pressSequence(page, "g", "l");
  await expect(page).toHaveURL(/\/music\/liked$/u);
  await expect(page.getByRole("heading", { name: "Liked songs", level: 1 })).toBeVisible();
  // Had L opened Now Playing, F would close it again.
  await page.keyboard.press("f");
  await expect(view).toBeVisible();
  await expect(lyrics).toBeHidden();
  await page.keyboard.press("f");
  await expect(view).toBeHidden();

  await page.keyboard.press("]");
  await expect(songButton(player, QUIET)).toBeVisible();
  await page.keyboard.press("f");
  await expect(view.getByRole("button", { name: "No lyrics for this song" })).toBeDisabled();
  await page.keyboard.press("f");
  await expect(view).toBeHidden();

  // Had L opened Now Playing, F would close it again.
  await page.keyboard.press("l");
  await page.keyboard.press("f");
  await expect(view).toBeVisible();
  await expect(lyrics).toBeHidden();
});

test("] and [ skip as Shift+arrows do, arrows set the volume, S shuffles, Shift+L likes", async ({
  page,
}) => {
  if (stack === null) return;

  const player = await playFirstSong(page);

  await page.keyboard.press("]");
  await expect(songButton(player, QUIET)).toBeVisible();
  // Within three seconds of a song's start, previous goes back a song rather than restarting it.
  await page.keyboard.press("[");
  await expect(songButton(player, SUNG)).toBeVisible();
  await page.keyboard.press("Shift+ArrowRight");
  await expect(songButton(player, QUIET)).toBeVisible();
  await page.keyboard.press("Shift+ArrowLeft");
  await expect(songButton(player, SUNG)).toBeVisible();

  const volume = player.getByRole("slider", { name: "Volume" });

  // A new browser plays at full volume; each arrow moves it by 5%, never past full.
  await expect(volume).toHaveAttribute("aria-valuenow", "1");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(volume).toHaveAttribute("aria-valuenow", "0.9");
  await page.keyboard.press("ArrowUp");
  await expect(volume).toHaveAttribute("aria-valuenow", "0.95");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await expect(volume).toHaveAttribute("aria-valuenow", "1");

  const shuffle = shuffleButton(player);
  const shuffled = await shuffle.getAttribute("aria-pressed");

  await page.keyboard.press("s");
  await expect(shuffle).toHaveAttribute("aria-pressed", shuffled === "true" ? "false" : "true");
  await page.keyboard.press("s");
  await expect(shuffle).toHaveAttribute("aria-pressed", String(shuffled));

  await page.keyboard.press("Shift+L");
  await expect(player.getByRole("button", { name: `Unlike ${SUNG}`, exact: true })).toBeVisible();
  await page.keyboard.press("Shift+L");
  await expect(player.getByRole("button", { name: `Like ${SUNG}`, exact: true })).toBeVisible();
});

test("Enter plays and Shift+Enter shuffles an album or artist; . opens the menu; a focused button keeps Enter", async ({
  page,
}) => {
  if (stack === null) return;

  await openAlbum(page);

  const main = page.getByRole("main");
  const player = playerBar(page);
  const shuffle = shuffleButton(player);
  const pause = player.getByRole("button", { name: "Pause", exact: true });
  const play = player.getByRole("button", { name: "Play", exact: true });

  // The Play button's tooltip shows its key.
  await main.getByRole("button", { name: "Play", exact: true }).hover();
  await expect(page.getByText("↵", { exact: true })).toBeVisible();
  await page.mouse.move(0, 0);

  await page.keyboard.press("Enter");
  await expect(songButton(player, SUNG)).toBeVisible();
  await expect(pause).toBeVisible();
  await expect(shuffle).toHaveAttribute("aria-pressed", "false");
  // The song plays before the next key, as a person hears it before pressing on.
  await expect.poll(() => audioSeconds(page), { timeout: 30_000 }).toBeGreaterThan(0.5);
  await page.keyboard.press("Shift+Enter");
  await expect(shuffle).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press(" ");
  await expect(play).toBeVisible();

  // Enter on a focused "…" opens its menu and starts nothing.
  const more = main.getByRole("button", { name: `More actions for ${album}` });
  const menu = page.getByRole("menu");

  await more.focus();
  await page.keyboard.press("Enter");
  await expect(menu).toBeVisible();
  await expect(play).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await blur(page);

  // . opens the "…" menu with focus in it; Escape returns focus to "…".
  await page.keyboard.press(".");
  await expect(menu.getByRole("menuitem").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(more).toBeFocused();

  await page.goto("/music/artists");
  await page.getByRole("link", { name: artist }).first().click();
  await expect(page.getByRole("heading", { name: artist, level: 1 })).toBeVisible();
  await blur(page);
  await page.keyboard.press("s");
  await expect(shuffle).toHaveAttribute("aria-pressed", "false");

  await page.keyboard.press("Enter");
  await expect(songButton(player, SUNG)).toBeVisible();
  await expect(pause).toBeVisible();
  await expect(shuffle).toHaveAttribute("aria-pressed", "false");
  await expect.poll(() => audioSeconds(page), { timeout: 30_000 }).toBeGreaterThan(0.5);
  await page.keyboard.press("Shift+Enter");
  await expect(shuffle).toHaveAttribute("aria-pressed", "true");
  await expect(pause).toBeVisible();
});

test("G keys open each page and fire neither S nor L; typing in search fires nothing", async ({
  page,
}) => {
  if (stack === null) return;

  const player = await playFirstSong(page);
  const shuffle = shuffleButton(player);
  // Shuffle carries over from the person's last session, so the keys must leave it as it is.
  const shuffled = String(await shuffle.getAttribute("aria-pressed"));
  const view = nowPlaying(page);

  await pressSequence(page, "g", "a");
  await expect(page).toHaveURL(/\/music\/albums$/u);
  await expect(page.getByRole("heading", { name: "Albums", level: 1 })).toBeVisible();
  await pressSequence(page, "g", "r");
  await expect(page).toHaveURL(/\/music\/artists$/u);
  await expect(page.getByRole("heading", { name: "Artists", level: 1 })).toBeVisible();
  await pressSequence(page, "g", "s");
  await expect(page).toHaveURL(/\/music\/songs$/u);
  await expect(page.getByRole("heading", { name: "Songs", level: 1 })).toBeVisible();
  await expect(shuffle).toHaveAttribute("aria-pressed", shuffled);
  await pressSequence(page, "g", "h");
  await expect(page).toHaveURL(/\/music\/$/u);

  // On a page without the search field, / opens Search, whose field takes the letters typed.
  await page.keyboard.press("/");

  const field = page.getByRole("searchbox", { name: "Search your library" });

  await expect(field).toBeFocused();
  await page.keyboard.type("fqls] gh", { delay: 50 });
  await expect(field).toHaveValue("fqls] gh");
  await expect(page).toHaveURL(/\/music\/search/u);
  await expect(view).toBeHidden();
  await expect(page.getByRole("complementary", { name: "Queue" })).toBeHidden();
  await expect(shuffle).toHaveAttribute("aria-pressed", shuffled);
  await expect(songButton(player, SUNG)).toBeVisible();
  await expect(player.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
});

test("Settings lists each shortcut once with every key, and PageDown still scrolls it", async ({
  page,
}) => {
  if (stack === null) return;

  await openAlbum(page);
  await page.setViewportSize({ width: 1440, height: 600 });
  await page.goto("/music/settings/playback");

  const main = page.getByRole("main");
  const keys = main.getByRole("region", { name: "Player" });
  const next = page.getByRole("term").filter({ hasText: /^Next song$/u });

  await expect(keys.getByRole("term").filter({ hasText: /^Next song$/u })).toHaveCount(1);
  await expect(keys.locator("div").filter({ has: next })).toHaveText(
    /^Next song\s*\]\s*or\s*Shift\s*→$/u,
  );
  await expect(
    main.getByRole("region", { name: "Album, playlist, or artist page" }).getByRole("term"),
  ).toHaveText(["Play", "Shuffle", "More actions: queue, add to a playlist, copy link"]);

  // A click inside the page leaves nothing focused, and PageDown scrolls the page it landed on.
  await main.getByText(/^Applies to this browser/u).click();
  await page.keyboard.press("PageDown");
  await expect.poll(() => main.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
});
