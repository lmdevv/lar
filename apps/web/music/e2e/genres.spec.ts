import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { startMediaService, writeLibraryFolder } from "./media-service";
import type { FixtureSong, MediaService } from "./media-service";
import { NO_STACK, addManagedLibrary, reachableStack, signIn } from "./people";
import type { Person } from "./people";

const stack = await reachableStack();

test.skip(stack === null, NO_STACK);

test.describe.configure({ mode: "serial" });

const run = Date.now().toString(36);

/** Names that a path, a file server, or a page could read as something else. */
const HARD_NAMES = ["AC/DC", "Vol.1", "..", "100% #?", "<b>x</b>", "🎸 موسيقى"].map((name) =>
  name === ".." ? name : `${name} ${run}`,
);

/** More genres than one page of the list holds, so the last is on its second. */
const FILLERS = Array.from({ length: 56 }, (_, n) => `Filler ${String(n).padStart(2, "0")} ${run}`);

/** The genre on the list's last page, tagged in two spellings. It reads as the one scanned first. */
const LAST = `Zouk ${run}`;

const LAST_ALBUMS = [`Early ${run}`, `Late ${run}`] as const;

/** Titled to sort last, so other tests find their songs on the first page of Songs. */
const song = (genre: string, album: string, year: number): FixtureSong => ({
  title: `Zz ${album}`,
  artist: `Genre Band ${run}`,
  albumArtist: `Genre Band ${run}`,
  album,
  track: 1,
  seconds: 20,
  frequency: 330,
  genre,
  year,
});

let media: MediaService | undefined;

let person: Person | undefined;

test.beforeAll(async () => {
  test.setTimeout(180_000);

  if (stack === null) return;

  const root = await writeLibraryFolder([
    ...[...HARD_NAMES, ...FILLERS].map((genre, n) => song(genre, `Album ${n} ${run}`, 2000)),
    song(LAST, LAST_ALBUMS[0], 1990),
    song(LAST.toUpperCase(), LAST_ALBUMS[1], 2020),
  ]);

  media = await startMediaService(stack, root);
  person = (await addManagedLibrary(stack, root)).manager;
});

test.afterAll(async () => {
  await media?.stop();
});

const tile = (page: Page, genre: string) =>
  page.getByRole("main").getByRole("link", { name: genre, exact: genre !== LAST });

const heading = (page: Page, genre: string) =>
  page.getByRole("heading", { name: genre, exact: genre !== LAST, level: 1 });

/** Signs in and opens the genres from the sidebar. */
const openGenres = async (page: Page): Promise<void> => {
  if (person === undefined) throw new Error("No person to sign in as.");

  await signIn(page, person);
  await page.goto("/music/");
  await page.getByRole("link", { name: "Genres", exact: true }).click();
  await expect(heading(page, "Genres")).toBeVisible();
};

/** Scrolls the list until it has loaded `genre`, which may be on its second page. */
const reach = async (page: Page, genre: string): Promise<void> => {
  const tiles = page.getByRole("main").getByRole("link");

  await expect(async () => {
    await tiles.last().scrollIntoViewIfNeeded();
    await expect(tile(page, genre)).toBeAttached({ timeout: 500 });
  }).toPass({ timeout: 15_000 });
  await tile(page, genre).scrollIntoViewIfNeeded();
};

test("a genre opens on its albums in every spelling, and Back returns to its place", async ({
  page,
}) => {
  await openGenres(page);
  await reach(page, LAST);

  const main = page.getByRole("main");
  const scrolled = () => main.evaluate((element) => element.scrollTop);
  const left = await scrolled();

  expect(left).toBeGreaterThan(0);
  await tile(page, LAST).click();
  await expect(heading(page, LAST)).toBeVisible();
  await expect(main.getByText("2 albums", { exact: true })).toBeVisible();

  const albums = main.getByRole("link", { name: /^(?:Early|Late) /u });

  await expect(albums).toHaveText([...LAST_ALBUMS].toReversed());

  await page.goBack();
  await expect(tile(page, LAST)).toBeInViewport();
  await expect.poll(scrolled).toBe(left);
});

test("Enter plays the genre's mix from its page", async ({ page }) => {
  await openGenres(page);
  await page.goto(`/music/genres/${LAST.replace(" ", "_")}`);
  await expect(heading(page, LAST)).toBeVisible();
  await page.keyboard.press("Enter");

  const player = page.getByRole("region", { name: "Player" });

  await expect(player.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
  await expect(player).toContainText(/Zz (?:Early|Late) /u);
});

for (const name of HARD_NAMES) {
  test(`the genre ${name.replace(run, "").trim()} survives its address, a reload, and Back`, async ({
    page,
  }) => {
    await openGenres(page);
    await reach(page, name);
    await tile(page, name).click();
    await expect(heading(page, name)).toBeVisible();
    await page.reload();
    await expect(heading(page, name)).toBeVisible();
    await expect(page.getByRole("button", { name: `Play ${name} mix`, exact: true })).toBeVisible();
    await page.goBack();
    await expect(heading(page, "Genres")).toBeVisible();
    await reach(page, name);
  });
}

test("a genre nobody has says so, and G then E opens the list", async ({ page }) => {
  await openGenres(page);
  await page.goto(`/music/genres/Nothing_${run}`);
  await expect(heading(page, "This genre isn't in your library")).toBeVisible();
  await page.keyboard.press("g");
  await page.keyboard.press("e");
  await expect(heading(page, "Genres")).toBeVisible();
});

test("a genre far down the list opens at its top on a phone, and Back returns there", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 480 });

  if (person === undefined) throw new Error("No person to sign in as.");

  await signIn(page, person);
  await page.goto("/music/genres");
  await expect(tile(page, HARD_NAMES[0] ?? "")).toBeVisible();
  await reach(page, LAST);

  const main = page.getByRole("main");
  const scrolled = () => main.evaluate((element) => element.scrollTop);
  const left = await scrolled();

  await tile(page, LAST).click();
  await expect(main.getByRole("link", { name: /^Late /u })).toBeAttached();
  expect(await main.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
  await expect.poll(scrolled).toBe(0);

  // A connection or Jam banner can appear above the page in the meantime.
  await main.evaluate((element) => element.before(document.createElement("div")));
  await page.goBack();
  await expect(tile(page, LAST)).toBeInViewport();
  await expect.poll(scrolled).toBe(left);
});

test("both pages fit a phone, two genres across", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });

  if (person === undefined) throw new Error("No person to sign in as.");

  await signIn(page, person);
  await page.goto("/music/genres");

  await expect(tile(page, HARD_NAMES[0] ?? "")).toBeVisible();

  const widths = await page
    .getByRole("main")
    .getByRole("link")
    .evaluateAll((links) => links.slice(0, 3).map((link) => link.getBoundingClientRect().width));

  const fits = () =>
    page.getByRole("main").evaluate((element) => element.scrollWidth <= element.clientWidth);

  expect(widths.every((width) => width > 140 && width < 195)).toBe(true);
  expect(await fits()).toBe(true);
  await tile(page, HARD_NAMES[0] ?? "").click();
  await expect(heading(page, HARD_NAMES[0] ?? "")).toBeVisible();
  expect(await fits()).toBe(true);
});
