import { devices, expect, test } from "@playwright/test";
import type { Browser, Locator, Page, Request, WebSocketRoute } from "@playwright/test";
import type { PlatformSdk } from "@lar-media/sdk/promise";

import { fingerOn } from "./finger";
import type { Point } from "./finger";
import { idOf, inTurn, photos } from "./harness";
import { holdSocket } from "./held-socket";
import {
  LIBRARY_FILES,
  TOLD_FILE,
  VIDEO_SECONDS,
  addEmptyLibraries,
  addPhotoLibrary,
  fillVault,
  openPhotoServer,
  removePhotoLibrary,
  shareLibrary,
  userIdOf,
} from "./household";
import type { PhotoServer } from "./household";
import { buildMediaService } from "./media-service";
import { shortenPasses } from "./passes";
import { createPerson, ensureOwner, signIn, signInClient } from "./people";
import type { Person } from "./people";
import { drawUndrawnVideo, photoToolsAvailable } from "./photo-files";
import { quickClock } from "./quick-clock";
import type { QuickClock } from "./quick-clock";
import { openTile } from "./shared-device";
import { stackEnv } from "./stack-env";
import type { StackEnv } from "./stack-env";
import { stillClock } from "./still-clock";
import { startStuckServer } from "./stuck-server";

const stack = stackEnv();

const hasTools = await photoToolsAvailable();

test.skip(stack === null, "needs the dev stack: scripts/dev-stack.sh up");

test.skip(!hasTools, "needs ffmpeg, exiftool, and heif-dec");

// The tests share one media server, which has the stack's one port for it.
test.describe.configure({ mode: "default" });

const VAULT_FILES = [
  "IMG_20240718_120000.jpg",
  "IMG_20240710_120000.jpg",
  "IMG_20240312_120000.jpg",
];

/** Cy's own photos, newest first. */
const CYS = [
  "IMG_20240504_120000.jpg",
  "IMG_20240503_120000.jpg",
  "IMG_20240502_120000.jpg",
  "IMG_20240501_120000.jpg",
];

/** Ada's own photos and the family's, newest first, by when each was taken. */
const ADAS = [...VAULT_FILES, ...LIBRARY_FILES].toSorted((one, other) =>
  one.slice(4) < other.slice(4) ? 1 : -1,
);

interface Household {
  readonly stack: StackEnv;
  readonly server: PhotoServer;
  /** Has a vault, and sees the family's library. */
  readonly ada: Person;
  /** Sees the family's library alone. */
  readonly bo: Person;
}

let household: Household | null = null;

/** What takes the household down again, the last thing set up first. */
const undo: Array<() => Promise<void>> = [];

const home = (): Household => {
  if (household === null) throw new Error("The household is not set up");

  return household;
};

test.beforeAll(async () => {
  test.setTimeout(180_000);

  if (stack === null || !hasTools) return;

  await ensureOwner(stack);
  buildMediaService();

  const server = await openPhotoServer(stack);

  undo.unshift(server.stop);

  const ada = await createPerson(stack, "member");
  const bo = await createPerson(stack, "member");
  const family = await addPhotoLibrary(server, "Family");

  undo.unshift(() => removePhotoLibrary(server, family));
  await shareLibrary(server, family, [ada, bo]);
  await fillVault(server, ada, VAULT_FILES);
  household = { stack, server, ada, bo };
});

test.afterAll(() => inTurn(undo.length, async (number) => undo[number - 1]?.()));

/** Whether every picture on the page has arrived. */
const allDrawn = (page: Page): Promise<boolean> =>
  page.evaluate(() => {
    const images = [...document.querySelectorAll<HTMLImageElement>("[data-tile] img")];

    return images.length > 0 && images.every((image) => image.complete && image.naturalWidth > 0);
  });

const openPhotos = async (page: Page, person: Person, count: number): Promise<void> => {
  await signIn(page, person);
  await page.goto("/photos/");
  await expect(photos(page)).toHaveCount(count);
  await expect.poll(() => allDrawn(page)).toBe(true);
};

const viewer = (page: Page): Locator => page.getByRole("dialog", { name: "Open photo" });

const tileOf = (page: Page, file: string): Locator => photos(page).nth(ADAS.indexOf(file));

/** Selects photos by their checks. */
const pick = async (page: Page, files: ReadonlyArray<string>): Promise<void> => {
  await inTurn(files.length, async (n) => {
    const at = ADAS.indexOf(files[n - 1] ?? "");

    await photos(page).nth(at).hover();
    await page.getByRole("checkbox").nth(at).click();
  });

  await expect(page.getByText(`${files.length} selected`)).toBeAttached();
};

/** What the viewer tells a screen reader of the open photo. */
const said = (page: Page): Locator => viewer(page).locator('p[role="status"]');

/** The open photo's large picture, once it is drawn. */
const largeDrawn = (page: Page): Promise<boolean> =>
  viewer(page).evaluate((dialog) =>
    [
      ...dialog.querySelectorAll<HTMLImageElement>(
        '[aria-hidden="false"] > [data-slot="photo"] img',
      ),
    ].some(({ src, naturalWidth }) => src.includes("/preview/") && naturalWidth > 0),
  );

/** The id of the photo drawn in the middle of the screen, whichever the viewer says is open. */
const middle = (page: Page): Promise<string | undefined> =>
  viewer(page)
    .locator('[data-slot="stage"]')
    .evaluate((stage) => {
      const { left, top, width, height } = stage.getBoundingClientRect();
      const there = document.elementsFromPoint(left + width / 2, top + height / 2);

      const image = there
        .filter((element) => stage.contains(element))
        .find((element) => element instanceof HTMLImageElement);

      return image?.src.split("/photos/image/")[1]?.split("/")[0];
    });

/** Waits until a photo is open and in the middle, with its large picture. */
const isOpen = async (page: Page, id: string): Promise<void> => {
  await expect(page).toHaveURL(new RegExp(`[?&]photo=${id}$`, "u"));
  await expect.poll(() => middle(page)).toBe(id);
  await expect.poll(() => largeDrawn(page)).toBe(true);
};

const place = (page: Page): Promise<number> =>
  page.locator("video").evaluate((film: HTMLVideoElement) => film.currentTime);

/** Waits until a video that has just been opened, or loaded again, plays past `seconds`. */
const hasBegun = (page: Page, seconds: number): Promise<void> =>
  expect.poll(() => place(page), { timeout: 15_000 }).toBeGreaterThan(seconds);

test("shows each person their vault and the libraries they see, and no one else's", async ({
  page,
  browser,
}) => {
  const { ada, bo } = home();

  await openPhotos(page, ada, ADAS.length);
  await expect(page.getByRole("heading", { name: "July 2024" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Archive" })).toBeVisible();

  const mine = await idOf(tileOf(page, "IMG_20240710_120000.jpg"));

  const context = await browser.newContext();
  const other = await context.newPage();

  await openPhotos(other, bo, LIBRARY_FILES.length);
  await expect(other.getByRole("link", { name: "Favorites" })).toBeVisible();
  await expect(other.getByRole("link", { name: "Archive" })).toHaveCount(0);
  await other.goto(`/photos/?photo=${mine}`);
  await expect(other.getByRole("heading", { name: "This photo is gone" })).toBeVisible();
  await expect(viewer(other).locator("img")).toHaveCount(0);

  await other.goto("/");
  await expect(other.getByRole("main").getByRole("link", { name: "Photos" })).toBeVisible();
  await context.close();
});

test("opens a photo at an address of its own, and goes back to its place", async ({ page }) => {
  await openPhotos(page, home().ada, ADAS.length);

  const told = tileOf(page, TOLD_FILE);
  const id = await idOf(told);

  await told.click();
  await expect(page).toHaveURL(`/photos/?photo=${id}`);
  await expect.poll(() => largeDrawn(page)).toBe(true);

  // A library's photo stays as its folder has it.
  await expect(viewer(page).getByRole("button", { name: "Favorite" })).toBeVisible();
  await expect(viewer(page).getByRole("button", { name: "Move to trash" })).toHaveCount(0);

  await page.keyboard.press("i");

  const details = page.getByRole("complementary", { name: "Details" });

  await expect(details).toContainText("July 3, 2024 at 2:05 PM");
  await expect(details).toContainText("UTC+02:00");
  await expect(details).toContainText(TOLD_FILE);
  await expect(details).toContainText("2400 × 1600");
  await expect(details).toContainText("Lar Camera One");
  await expect(details).toContainText("59.91000, 10.75000");
  await expect(details).toContainText("Family");
  await page.keyboard.press("i");
  await expect(details).toHaveCount(0);

  const saving = page.waitForEvent("download");

  await viewer(page).getByRole("link", { name: "Download" }).click();
  expect((await saving).suggestedFilename()).toBe(TOLD_FILE);
  await expect(viewer(page)).toBeVisible();

  await page.keyboard.press("ArrowRight");
  await expect(page).toHaveURL(
    `/photos/?photo=${await idOf(photos(page).nth(ADAS.indexOf(TOLD_FILE) + 1))}`,
  );
  await page.keyboard.press("ArrowLeft");
  await expect(page).toHaveURL(`/photos/?photo=${id}`);
  await viewer(page).hover();
  await viewer(page).getByRole("button", { name: "Newer photo" }).click();
  await expect(page).not.toHaveURL(`/photos/?photo=${id}`);

  await page.goBack();
  await expect(page).toHaveURL("/photos/");
  await expect(viewer(page)).toHaveCount(0);
  await expect(photos(page)).toHaveCount(ADAS.length);
});

test("opens a shared address by itself, zooms in, and closes to the timeline", async ({ page }) => {
  const { ada } = home();

  await openPhotos(page, ada, ADAS.length);

  const id = await idOf(tileOf(page, TOLD_FILE));

  const shared = await page.context().newPage();

  await shared.goto(`/photos/?photo=${id}`);
  await expect.poll(() => largeDrawn(shared)).toBe(true);

  await shared.keyboard.press("+");
  await shared.keyboard.press("+");

  // Zoomed in, the photo's own pixels are drawn over the large picture.
  const own = viewer(shared).locator('img[src*="/original/"]');

  await expect(own).toHaveJSProperty("naturalWidth", 2400);
  await shared.keyboard.press("-");
  await shared.keyboard.press("-");
  await expect(own).toHaveCount(0);

  await shared.keyboard.press("Escape");
  await expect(shared).toHaveURL("/photos/");
  await expect(photos(shared)).toHaveCount(ADAS.length);
});

test("plays a long video on from its place when its pass runs out", async ({ page }) => {
  test.setTimeout(120_000);

  const { ada, stack: running } = home();

  await signIn(page, ada);
  await shortenPasses(page, running, await userIdOf(running, ada), { count: 1, lifetimeMs: 9000 });

  const statuses: Array<number> = [];

  page.on("response", (response) => {
    if (response.url().includes("/play/")) statuses.push(response.status());
  });

  await page.goto("/photos/");
  await tileOf(page, "VID_20240716_120000.mp4").click();
  await hasBegun(page, 1);

  // Past what the browser loaded ahead, so the pass that ended is what it asks for the rest with.
  await page.waitForTimeout(9000);

  const isMuted = () => page.locator("video").evaluate((film: HTMLVideoElement) => film.muted);

  await viewer(page).getByRole("button", { name: "Mute" }).click();
  await expect(viewer(page).getByRole("button", { name: "Unmute" })).toBeVisible();
  expect(await isMuted()).toBe(true);
  await page.keyboard.press("m");
  await expect(viewer(page).getByRole("button", { name: "Mute" })).toBeVisible();
  expect(await isMuted()).toBe(false);

  const seek = viewer(page).getByRole("slider", { name: "Seek" });

  await seek.focus();
  await page.keyboard.press("End");
  await inTurn(2, () => page.keyboard.press("ArrowLeft"));

  // Here the media server is another origin than the page, whose refusal some versions of Chromium
  // keep from the video and ask again. The page then loads it anew after 30 silent seconds.
  await expect.poll(() => statuses.includes(401), { timeout: 45_000 }).toBe(true);

  await expect
    .poll(() => page.locator("video").evaluate((film: HTMLVideoElement) => film.ended), {
      timeout: 25_000,
    })
    .toBe(true);
  expect(await place(page)).toBeCloseTo(VIDEO_SECONDS, 0);
});

test("shows the pictures of a pass that ran out, with a new one", async ({ page }) => {
  const { ada, stack: running } = home();

  await signIn(page, ada);
  await shortenPasses(page, running, await userIdOf(running, ada), { count: 1, lifetimeMs: 1000 });

  let refused = 0;

  page.on("response", (response) => {
    if (response.url().includes("/photos/image/") && response.status() === 401) refused += 1;
  });

  // The pictures are asked for once the pass is of no use any more: one ends on a whole second.
  await page.route("**/photos/image/**", async (route) => {
    if (route.request().method() === "GET") {
      await new Promise((resolve) => setTimeout(resolve, 2500));
    }

    await route.continue();
  });

  await page.goto("/photos/");
  await expect(photos(page)).toHaveCount(ADAS.length);
  await expect.poll(() => refused).toBeGreaterThan(0);
  await expect.poll(() => allDrawn(page), { timeout: 15_000 }).toBe(true);
});

test("archives, trashes, restores, and favorites what is selected, and takes it back", async ({
  page,
}) => {
  await openPhotos(page, home().ada, ADAS.length);

  // One photo of the vault and one of the library, which stays as its folder has it.
  await pick(page, ["IMG_20240710_120000.jpg", TOLD_FILE]);
  await page.getByRole("button", { name: "Archive", exact: true }).click();
  await expect(photos(page)).toHaveCount(ADAS.length - 1);
  await expect(page.getByRole("toolbar", { name: "Selection" })).toHaveCount(0);
  await expect(page.getByText("Photo archived, 1 library photo stays")).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(photos(page)).toHaveCount(ADAS.length);

  await pick(page, ["IMG_20240718_120000.jpg", "IMG_20240710_120000.jpg"]);
  await page.getByRole("button", { name: "Archive", exact: true }).click();
  await expect(photos(page)).toHaveCount(ADAS.length - 2);
  await page.getByRole("link", { name: "Archive" }).click();
  await expect(page.getByRole("heading", { name: "Archive", level: 1 })).toBeVisible();
  await expect(page).toHaveTitle("Archive · Lar Photos");
  await expect(photos(page)).toHaveCount(2);
  await photos(page).first().hover();
  await page.getByRole("checkbox").first().click();
  await photos(page).nth(1).click();
  await page.getByRole("button", { name: "Unarchive" }).click();
  await expect(page.getByText("Nothing archived")).toBeVisible();

  await page.getByRole("link", { name: "Lar Photos" }).click();
  await expect(photos(page)).toHaveCount(ADAS.length);
  await pick(page, ["IMG_20240312_120000.jpg"]);
  await page.getByRole("button", { name: "Move to trash" }).click();
  await expect(photos(page)).toHaveCount(ADAS.length - 1);
  await page.getByRole("link", { name: "Trash" }).click();
  await photos(page).first().click();
  // The tab never names a photo.
  await expect(page).toHaveTitle("Trash · Lar Photos");
  await expect(viewer(page).getByRole("button", { name: "Restore" })).toBeVisible();
  await expect(viewer(page).getByRole("button", { name: "Favorite" })).toHaveCount(0);
  await viewer(page).getByRole("button", { name: "Restore" }).click();
  await expect(page.getByText("The trash is empty")).toBeVisible();

  await page.getByRole("link", { name: "Lar Photos" }).click();
  await pick(page, ["IMG_20240718_120000.jpg", TOLD_FILE]);
  await page.getByRole("button", { name: "Add to favorites" }).click();
  await expect(page.getByRole("toolbar", { name: "Selection" })).toHaveCount(0);
  await page.getByRole("link", { name: "Favorites" }).click();
  await expect(photos(page)).toHaveCount(2);
  await expect(page).toHaveTitle("Favorites · Lar Photos");
  await photos(page).first().click();
  await viewer(page).getByRole("button", { name: "Favorite", pressed: true }).click();
  await expect(photos(page)).toHaveCount(1);
  await page.keyboard.press("Escape");
  await photos(page).first().hover();
  await page.getByRole("checkbox").first().click();
  await page.getByRole("button", { name: "Remove from favorites" }).click();
  await expect(page.getByText("No favorites yet")).toBeVisible();
});

test("goes on to the next photo when the open one is put in the trash", async ({ page }) => {
  await openPhotos(page, home().ada, ADAS.length);

  const at = ADAS.indexOf("IMG_20240710_120000.jpg");
  const next = await idOf(photos(page).nth(at + 1));

  await photos(page).nth(at).click();
  await viewer(page).getByRole("button", { name: "Move to trash" }).click();
  await expect(page).toHaveURL(`/photos/?photo=${next}`);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(viewer(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(photos(page)).toHaveCount(ADAS.length);
});

test("follows what another device does while the page is open", async ({ page }) => {
  const { ada, server, stack: running } = home();

  await openPhotos(page, ada, ADAS.length);

  const platform = await signInClient(running, ada);

  try {
    const { page: rows } = await platform.photos.timeline.page({
      shelf: "timeline",
      paginationOpts: { numItems: 200, cursor: null },
    });

    const [newest] = rows;

    if (newest === undefined || !newest.inVault) throw new Error("The newest photo is Ada's own");

    const photoIds = [newest.id];
    const tile = page.locator(`[data-tile="${newest.id}"]`);

    await platform.photos.assets.favorite({ photoIds, favorite: true });
    await expect(tile).toHaveAccessibleName(/^Favorite photo/u);
    await platform.photos.assets.favorite({ photoIds, favorite: false });
    await expect(tile).toHaveAccessibleName(/^Photo/u);

    await tile.click();
    await expect(viewer(page).getByRole("button", { name: "Move to trash" })).toBeVisible();
    await platform.photos.assets.trash({ photoIds });
    await expect(viewer(page).getByRole("button", { name: "Restore" })).toBeVisible();
    await platform.photos.assets.restore({ photoIds });
    await expect(viewer(page).getByRole("button", { name: "Move to trash" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(photos(page)).toHaveCount(ADAS.length);

    await fillVault(server, ada, ["IMG_20240801_120000.jpg"]);
    await expect(photos(page)).toHaveCount(ADAS.length + 1);
    await expect(page.getByRole("heading", { name: "August 2024" })).toBeVisible();
    await expect.poll(() => allDrawn(page)).toBe(true);

    const arrived = await idOf(photos(page).first());

    await platform.photos.assets.trash({
      photoIds: rowsNamed(
        await platform.photos.timeline.page({
          shelf: "timeline",
          month: "2024-08",
          paginationOpts: { numItems: 10, cursor: null },
        }),
      ),
    });
    await expect(page.locator(`[data-tile="${arrived}"]`)).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "August 2024" })).toHaveCount(0);
  } finally {
    await platform.dispose();
  }
});

const rowsNamed = <Id>({ page }: { readonly page: ReadonlyArray<{ readonly id: Id }> }) =>
  page.map(({ id }) => id);

test("keeps the photos through a lost connection, and catches up after it", async ({ page }) => {
  const { ada, stack: running } = home();
  const open = new Set<WebSocketRoute>();
  let reachable = true;

  await signIn(page, ada);

  await page.routeWebSocket("**/sync", async (route) => {
    if (!reachable) {
      await route.close({ code: 1011 });

      return;
    }

    open.add(route);
    route.connectToServer();
  });

  await page.goto("/photos/");
  await expect(photos(page)).toHaveCount(ADAS.length);

  const { page: rows } = await readTimeline(running, ada);
  const own = rows.find(({ inVault }) => inVault);

  if (own === undefined) throw new Error("Ada has photos of their own");

  reachable = false;
  await Promise.all([...open].map((route) => route.close({ code: 1011 })));
  await expect(page.getByText("Reconnecting")).toBeAttached();
  await expect(photos(page)).toHaveCount(ADAS.length);

  // A photo opens with what the page already knows.
  await tileOf(page, TOLD_FILE).click();
  await expect.poll(() => largeDrawn(page)).toBe(true);
  await page.keyboard.press("Escape");

  const platform = await signInClient(running, ada);

  try {
    await platform.photos.assets.archive({ photoIds: [own.id], archived: true });
    reachable = true;
    await expect(photos(page)).toHaveCount(ADAS.length - 1, { timeout: 45_000 });
    await expect(page.getByText("Reconnecting")).toHaveCount(0);
  } finally {
    await platform.photos.assets.archive({ photoIds: [own.id], archived: false });
    await platform.dispose();
  }
});

const readTimeline = async (running: StackEnv, person: Person) => {
  const platform = await signInClient(running, person);

  try {
    return await platform.photos.timeline.page({
      shelf: "timeline",
      paginationOpts: { numItems: 200, cursor: null },
    });
  } finally {
    await platform.dispose();
  }
};

test("says over an open photo that the server is out of reach, and moves nothing", async ({
  browser,
}) => {
  const { context, phone } = await openPhone(browser);
  const open = new Set<WebSocketRoute>();
  let reachable = true;

  // The narrowest phone there is.
  await phone.setViewportSize({ width: 320, height: 640 });
  await signIn(phone, home().ada);
  await phone.routeWebSocket("**/sync", async (route) => {
    if (reachable) {
      open.add(route);
      route.connectToServer();
    } else await route.close({ code: 1011 });
  });
  await phone.goto("/photos/");
  await photos(phone).first().tap();
  await expect.poll(() => largeDrawn(phone)).toBe(true);

  const buttons = viewer(phone).getByRole("button");
  const sign = viewer(phone).getByTitle("Reconnecting");
  const download = viewer(phone).getByRole("link", { name: "Download" });
  const favorite = viewer(phone).getByRole("button", { name: "Favorite" });
  const back = viewer(phone).getByRole("button", { name: "Back" });

  const places = async () => [
    ...(await Promise.all((await buttons.all()).map((button) => button.boundingBox()))),
    await download.boundingBox(),
  ];

  // Once the viewer has come in, and moves no more.
  await favorite.click({ trial: true });
  await favorite.focus();

  const before = await places();

  expect(before.length).toBeGreaterThan(5);
  reachable = false;
  await Promise.all([...open].map((route) => route.close({ code: 1011 })));
  await expect(sign).toBeVisible();
  expect(await places()).toEqual(before);
  await expect(favorite).toBeFocused();

  const [at, left, right] = await Promise.all([
    sign.boundingBox(),
    back.boundingBox(),
    favorite.boundingBox(),
  ]);

  if (at === null || left === null || right === null) throw new Error("The bar is drawn");

  // Between the way back and the buttons, over neither.
  expect(at.x).toBeGreaterThanOrEqual(left.x + left.width);
  expect(at.x + at.width).toBeLessThanOrEqual(right.x);

  reachable = true;
  await expect(sign).toHaveCount(0, { timeout: 45_000 });
  await context.close();
});

test("shows nothing of a person's photos on their tile on a shared device", async ({ page }) => {
  const { ada, stack: running } = home();
  const unlist = await openTile(page, running, ada);

  try {
    await expect(page.getByRole("main").getByRole("link", { name: "Movies" })).toBeVisible();
    await expect(page.getByRole("link", { name: /Photos/u })).toHaveCount(0);

    let pictures = 0;
    const asked: Array<string> = [];

    page.on("request", (request) => {
      if (request.url().includes("/photos/image/")) pictures += 1;
    });

    page.on("websocket", (socket) =>
      socket.on("framesent", ({ payload }) => {
        for (const [, name = ""] of payload.toString().matchAll(/"udfPath":"([^"]+)"/gu)) {
          asked.push(name);
        }
      }),
    );

    await inTurn(2, async (number) => {
      await page.goto(number === 1 ? "/photos/" : "/photos/favorites");
      await expect(page.getByText("Photos stay private here")).toBeVisible();
      await expect(photos(page)).toHaveCount(0);
      // What a page asks for late has had the time to go out.
      await page.waitForTimeout(500);
    });

    expect(pictures).toBe(0);
    expect(asked).toContain("core/auth/sessions:current");
    expect(asked.filter((name) => name.startsWith("photos/"))).toEqual([]);
  } finally {
    await unlist();
  }
});

/** Counts the products a page draws, each number it ever has from its first frame on. */
const noteProducts = (): void => {
  const counts = new Set<number>();

  const look = (): void => {
    const { length } = document.querySelectorAll("main li a");

    if (length > 0) counts.add(length);

    document.documentElement.dataset["products"] = [...counts].join();
    requestAnimationFrame(look);
  };

  // The page has no element yet when this runs.
  requestAnimationFrame(look);
};

test("lays out Lar's home at once for a person with photos", async ({ browser }) => {
  // One has a vault, and the other a library that is shared with them.
  await inTurn(2, async (number) => {
    const person = number === 1 ? home().ada : home().bo;
    const context = await browser.newContext();
    const page = await context.newPage();

    await page.addInitScript(noteProducts);
    await signIn(page, person);
    await page.goto("/home");
    await expect(page.getByRole("main").getByRole("link", { name: /^Photos/u })).toBeVisible();
    await page.waitForTimeout(500);
    await expect(page.locator("html")).toHaveAttribute("data-products", "3");
    await context.close();
  });
});

const openPhone = async (browser: Browser) => {
  const context = await browser.newContext(devices["Pixel 7"]);

  return { context, phone: await context.newPage() };
};

test("turns photos with a swipe on a phone, and closes one pulled down", async ({ browser }) => {
  const { context, phone } = await openPhone(browser);

  await openPhotos(phone, home().ada, ADAS.length);

  const at = ADAS.indexOf(TOLD_FILE);
  const [own, older] = [await idOf(photos(phone).nth(at)), await idOf(photos(phone).nth(at + 1))];

  await photos(phone).nth(at).tap();
  await expect.poll(() => largeDrawn(phone)).toBe(true);

  const finger = await fingerOn(phone);

  await finger.drag([340, 450], [60, 455]);
  await expect(phone).toHaveURL(`/photos/?photo=${older}`);
  await finger.drag([60, 450], [340, 455]);
  await expect(phone).toHaveURL(`/photos/?photo=${own}`);

  // The address changes before the slide ends, and a finger put down meanwhile moves nothing.
  await phone.waitForTimeout(400);
  await finger.drag([200, 300], [205, 640]);
  await expect(phone).toHaveURL("/photos/");
  await expect(viewer(phone)).toHaveCount(0);
  await context.close();
});

/** Someone with a vault alone, so everything they see can be archived and put in the trash. */
interface Cy {
  readonly cy: Person;
  /** Cy on another device. */
  readonly cysOther: PlatformSdk;
}

let vaultAlone: Cy | null = null;

const alone = (): Cy => {
  if (vaultAlone === null) throw new Error("Cy is not set up");

  return vaultAlone;
};

/** Makes a Cy for one test, as a person signs in on no more than 20 new browsers an hour. */
const makeCy = async (): Promise<void> => {
  const { stack: running, server } = home();
  const cy = await createPerson(running, "member");

  await fillVault(server, cy, CYS);
  vaultAlone = { cy, cysOther: await signInClient(running, cy) };
};

type Rows = Awaited<ReturnType<PlatformSdk["photos"]["timeline"]["page"]>>["page"];

type Shelf = "archive" | "timeline" | "trash";

/** What Cy has on a shelf, as another device of theirs reads it. */
const cysOn = async (shelf: Shelf): Promise<Rows> => {
  const { page } = await alone().cysOther.photos.timeline.page({
    shelf,
    paginationOpts: { numItems: 200, cursor: null },
  });

  return page;
};

/** The ids of what Cy has on a shelf. */
const namesOn = async (shelf: Shelf) => rowsNamed({ page: await cysOn(shelf) });

const details = (page: Page): Locator => page.getByRole("complementary", { name: "Details" });

/** Holds a key down until it has repeated a few times, after the wait a keyboard makes first. */
const hold = async (page: Page, key: string): Promise<void> => {
  await page.keyboard.down(key);
  await page.waitForTimeout(660);
  await inTurn(5, () => page.keyboard.down(key));
  await page.keyboard.up(key);
};

/** The ids of Cy's favorites, as another device of theirs reads them. */
const favorites = async (): Promise<ReadonlyArray<string>> =>
  (await cysOn("timeline")).flatMap(({ id, favorite }) => (favorite ? [id] : []));

/** The rows' own ids for ids read from the page. */
const namesOf = async (ids: ReadonlyArray<string>) =>
  rowsNamed({ page: (await cysOn("timeline")).filter(({ id }) => ids.includes(id)) });

/** The id of the photo whose picture is at an address. */
const photoIn = (url: string): string => url.split("/photos/image/")[1]?.split("/")[0] ?? "";

/**
 * Waits until every picture is asked for, then lets the page's time pass until each has had as many
 * tries as it may, and none is left on the page.
 *
 * @param asked - How often each picture was asked for.
 * @param left - The pictures that are still on the page.
 */
const triesOver = async (
  { passUntil }: QuickClock,
  asked: ReadonlyMap<string, number>,
  { tries, left }: { readonly tries: ReadonlyArray<number>; readonly left: Locator },
): Promise<void> => {
  const counts = () => [...asked.values()];

  await expect.poll(() => counts().filter((count) => count > 0)).toHaveLength(tries.length);

  await passUntil(
    async () =>
      counts().every((count, at) => count >= (tries[at] ?? 0)) && (await left.count()) === 0,
  );

  expect(counts()).toEqual(tries);
};

/** The pictures of the tiles, drawn or on their way. */
const thumbs = (page: Page): Locator => page.locator("[data-tile] img");

/** Whether an address is of a photo's own file. */
const isOriginal = (address: string): boolean => address.includes("/original/");

/** For a finger that taps after its drag. */
const REST = { restMs: 150 };

/**
 * Opens the newer of someone's two photos and puts it in the trash, while the older one's month is
 * on the page and the photo itself is still on its way.
 */
const leaveForUnloaded = async (page: Page) => {
  const { stack: running, server } = home();
  const person = await createPerson(running, "member");

  await fillVault(server, person, ["IMG_20240601_120000.jpg", "IMG_20240301_120000.jpg"]);

  const [newest, oldest] = rowsNamed(await readTimeline(running, person));

  if (newest === undefined || oldest === undefined) throw new Error("The vault has two photos");

  const other = await signInClient(running, person);
  const socket = await holdSocket(page);

  try {
    // The older one comes to the timeline once the newer one is open, so what tells of it waits by
    // itself.
    await other.photos.assets.archive({ photoIds: [oldest], archived: true });
    await signIn(page, person);
    await page.goto(`/photos/?photo=${newest}`);
    await isOpen(page, newest);
    socket.holdFrom(oldest);
    await other.photos.assets.archive({ photoIds: [oldest], archived: false });
    await expect.poll(socket.waiting).toBeGreaterThan(0);
  } finally {
    await other.dispose();
  }

  await viewer(page).getByRole("button", { name: "Move to trash" }).click();
  await expect.poll(async () => rowsNamed(await readTimeline(running, person))).toEqual([oldest]);

  return { newest, oldest, socket };
};

test.describe("with a vault alone", () => {
  test.beforeEach(makeCy);
  test.afterEach(() => alone().cysOther.dispose());

  test("changes the photo in the middle after swipes there and back", async ({ browser }) => {
    const { context, phone } = await openPhone(browser);

    await openPhotos(phone, alone().cy, CYS.length);

    const [first = "", second = "", third = "", fourth = ""] = await namesOn("timeline");

    await phone.locator(`[data-tile="${third}"]`).tap();
    await isOpen(phone, third);

    const finger = await fingerOn(phone);
    const press = (name: string) => viewer(phone).getByRole("button", { name, exact: true }).tap();

    await finger.drag([60, 450], [340, 455], REST);
    await isOpen(phone, second);
    await press("Move to trash");
    await isOpen(phone, third);
    // The viewer moves on at once, before the server has the change.
    await expect.poll(() => namesOn("trash")).toEqual([second]);

    await finger.drag([60, 450], [340, 455], REST);
    await isOpen(phone, first);
    await phone.keyboard.press("Control+z");
    await expect(photos(phone)).toHaveCount(CYS.length);
    await isOpen(phone, first);
    await finger.drag([340, 450], [60, 455], REST);
    await isOpen(phone, second);
    await finger.drag([340, 450], [60, 455], REST);
    await isOpen(phone, third);
    await finger.drag([340, 450], [60, 455], REST);
    await isOpen(phone, fourth);
    await phone.waitForTimeout(600);
    await press("Archive");
    // The last one is gone, so the viewer goes back to the one before it.
    await isOpen(phone, third);
    await press("Favorite");
    await expect.poll(favorites).toEqual([third]);
    await expect.poll(() => namesOn("archive")).toEqual([fourth]);
    await context.close();
  });

  test("a press while the next photo slides in never changes the one sliding out", async ({
    browser,
  }) => {
    const { context, phone } = await openPhone(browser);

    await openPhotos(phone, alone().cy, CYS.length);

    const [, second = "", third = ""] = await namesOn("timeline");

    await phone.locator(`[data-tile="${third}"]`).tap();
    await isOpen(phone, third);

    const finger = await fingerOn(phone);
    const trash = viewer(phone).getByRole("button", { name: "Move to trash" });
    const { x = 0, y = 0 } = (await trash.boundingBox()) ?? {};

    await finger.drag([60, 450], [340, 455], REST);
    await phone.touchscreen.tap(x + 20, y + 20);
    await phone.waitForTimeout(1000);
    expect([[], [second]]).toContainEqual(await namesOn("trash"));
    expect(await middle(phone)).toBe(new URL(phone.url()).searchParams.get("photo"));
    await context.close();
  });

  test("a key or a screen reader's press while a photo slides out does nothing to it", async ({
    browser,
  }) => {
    const { context, phone } = await openPhone(browser);
    const whileStill = await stillClock(phone);

    await openPhotos(phone, alone().cy, CYS.length);

    const [first = "", second = ""] = await namesOn("timeline");

    await phone.locator(`[data-tile="${first}"]`).tap();
    await isOpen(phone, first);

    const finger = await fingerOn(phone);

    const trash = viewer(phone).getByRole("button", { name: "Move to trash" });
    const open = viewer(phone).locator('[data-slot="stage"] > [aria-hidden="false"]');

    /** Swipes, and presses while the photo slides on by itself, which it does until time passes. */
    const pressAsItSlides = (from: Point, to: Point, press: () => Promise<void>): Promise<void> =>
      whileStill(async ({ pass }) => {
        await finger.drag(from, to, REST);
        await expect(open).toHaveCSS("transition-duration", "0.22s");
        await trash.focus();
        await expect(trash).toBeFocused();
        await press();
        await pass(500);
      });

    // As a screen reader presses it, with no finger.
    await pressAsItSlides([340, 450], [60, 455], () =>
      trash.evaluate((button: HTMLElement) => button.click()),
    );
    await isOpen(phone, second);
    await pressAsItSlides([60, 450], [340, 455], () => phone.keyboard.press("Enter"));
    await isOpen(phone, first);
    await phone.waitForTimeout(500);
    expect(await namesOn("trash")).toEqual([]);

    // At rest again, the same press counts.
    await phone.keyboard.press("Enter");
    await isOpen(phone, second);
    await expect.poll(() => namesOn("trash")).toEqual([first]);
    await context.close();
  });

  test("nothing presses a photo a finger holds off its place, but Escape and Tab go on", async ({
    browser,
  }) => {
    const { context, phone } = await openPhone(browser);

    await openPhotos(phone, alone().cy, CYS.length);

    const [, second = ""] = await namesOn("timeline");

    await phone.locator(`[data-tile="${second}"]`).tap();
    await isOpen(phone, second);

    const finger = await fingerOn(phone);
    const trash = viewer(phone).getByRole("button", { name: "Move to trash" });
    const older = viewer(phone).getByRole("button", { name: "Older photo" });

    /** Holds the next photo in the middle of the screen. */
    const pull = async (): Promise<void> => {
      await finger.down(379, 425);
      await inTurn(4, async (step) => void (await finger.move(379 - step * 90, 425)));
      await expect.poll(() => middle(phone)).not.toBe(second);
    };

    await trash.focus();
    await pull();
    await phone.keyboard.press("Enter");
    await phone.keyboard.press("Space");
    await trash.evaluate((button: HTMLElement) => button.click());
    await phone.keyboard.press("ArrowRight");
    await expect(phone).toHaveURL(`/photos/?photo=${second}`);

    await older.focus();
    await phone.keyboard.press("Tab");
    await expect(older).not.toBeFocused();

    // Back to its place, where a press counts again.
    await inTurn(4, async (step) => void (await finger.move(19 + step * 90, 425)));
    await phone.waitForTimeout(150);
    // Slowly at the end, or the photo is flung on.
    await finger.move(378, 425);
    await finger.up();
    await phone.waitForTimeout(500);
    await isOpen(phone, second);
    expect(await namesOn("trash")).toEqual([]);

    await pull();
    await phone.keyboard.press("Escape");
    await expect(viewer(phone)).toHaveCount(0);
    await expect(phone).toHaveURL("/photos/");
    await finger.up();
    expect(await namesOn("trash")).toEqual([]);
    await context.close();
  });

  test("a press that began on another photo does nothing, however long it is held", async ({
    page,
  }) => {
    await openPhotos(page, alone().cy, CYS.length);

    const [first = "", second = "", third = ""] = await namesOn("timeline");

    await page.locator(`[data-tile="${first}"]`).click();
    await isOpen(page, first);

    const trash = viewer(page).getByRole("button", { name: "Move to trash" });

    await trash.hover();
    await page.mouse.down();
    await page.keyboard.press("ArrowRight");
    await isOpen(page, second);
    await page.waitForTimeout(1350);
    await page.mouse.up();

    // Space presses as it comes up.
    await trash.focus();
    await page.keyboard.down("Space");
    await page.keyboard.press("ArrowRight");
    await isOpen(page, third);
    await page.waitForTimeout(1350);
    await page.keyboard.up("Space");
    await page.waitForTimeout(500);
    expect(await namesOn("trash")).toEqual([]);

    // Another key that comes up meanwhile is no end of it.
    await page.keyboard.down("Space");
    await page.keyboard.press("ArrowLeft");
    await isOpen(page, second);
    await page.keyboard.up("Enter");
    await page.waitForTimeout(50);
    await page.keyboard.up("Space");
    await page.waitForTimeout(500);
    expect(await namesOn("trash")).toEqual([]);

    // With the window's focus the rest of it is gone, and the next press is a whole one.
    await page.keyboard.down("Space");
    await page.keyboard.press("ArrowRight");
    await isOpen(page, third);
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await trash.evaluate((button: HTMLElement) => button.click());
    await expect.poll(() => namesOn("trash")).toEqual([third]);
  });

  test("a steady clicker trashes a photo with every other click, and is never kept out", async ({
    page,
  }) => {
    const whileStill = await stillClock(page);

    await openPhotos(page, alone().cy, CYS.length);

    const ids = await namesOn("timeline");

    await photos(page).first().click();
    await isOpen(page, ids[0] ?? "");

    const trash = viewer(page).getByRole("button", { name: "Move to trash" });
    const { x = 0, y = 0 } = (await trash.boundingBox()) ?? {};

    await page.mouse.move(x + 20, y + 20);

    // Each second one could be the second half of a double click with the one before it.
    await whileStill(async ({ pass, until }) =>
      inTurn(5, async (count) => {
        const next = ids[Math.ceil(count / 2)];

        await page.mouse.down();
        await page.mouse.up();
        await until(async () => (await middle(page)) === next && largeDrawn(page));
        await pass(400);
      }),
    );

    await expect.poll(() => namesOn("trash")).toEqual(ids.slice(0, 3));
    await page.waitForTimeout(500);
    expect(await namesOn("trash")).toEqual(ids.slice(0, 3));
  });

  test("two clicks leave no button with the focus, though the second did nothing", async ({
    page,
  }) => {
    const whileStill = await stillClock(page);

    await openPhotos(page, alone().cy, CYS.length);

    const [first = "", second = "", third = ""] = await namesOn("timeline");

    /** Clicks twice where a button is, a moment apart. */
    const clickTwice = async (name: string): Promise<void> => {
      await viewer(page).getByRole("button", { name }).hover();
      await whileStill(async ({ pass }) => {
        await page.mouse.down();
        await page.mouse.up();
        await pass(200);
        await page.mouse.down();
        await page.mouse.up();
      });
    };

    const focused = (): Promise<string> =>
      page.evaluate(() => document.activeElement?.closest("button, a")?.outerHTML ?? "nothing");

    await page.locator(`[data-tile="${first}"]`).click();
    await isOpen(page, first);
    await clickTwice("Move to trash");
    await isOpen(page, second);
    await expect.poll(() => namesOn("trash")).toEqual([first]);
    await expect.poll(focused).toBe("nothing");

    await page.keyboard.press("ArrowRight");
    await isOpen(page, third);
    await page.keyboard.press("Space");
    await page.waitForTimeout(500);
    expect(await namesOn("trash")).toEqual([first]);

    // The second one lands on what is under the viewer.
    await clickTwice("Back");
    await expect(viewer(page)).toHaveCount(0);
    await expect.poll(focused).toBe("nothing");
    await expect(page).toHaveURL("/photos/");
  });

  test("two clicks on Undo take back one change", async ({ page }) => {
    const whileStill = await stillClock(page);

    await openPhotos(page, alone().cy, CYS.length);

    const [first = "", second = "", third = ""] = await namesOn("timeline");
    const trash = viewer(page).getByRole("button", { name: "Move to trash" });

    await page.locator(`[data-tile="${first}"]`).click();
    await isOpen(page, first);
    await trash.click();
    await isOpen(page, second);
    await page.waitForTimeout(600);
    await trash.click();
    await isOpen(page, third);
    await expect(page.getByText("Photo moved to the trash")).toHaveCount(2);
    await expect.poll(() => namesOn("trash")).toEqual([first, second]);

    // The one in front, whose place the other takes.
    const inFront = page.locator('[data-sonner-toast][data-front="true"]').getByRole("button");

    await inFront.hover();
    await page.waitForTimeout(500);
    await inFront.hover();
    await whileStill(async ({ pass }) => {
      await page.mouse.down();
      await page.mouse.up();
      await pass(300);
      await page.mouse.down();
      await page.mouse.up();
    });
    await expect.poll(() => namesOn("trash")).toEqual([first]);
    await page.waitForTimeout(500);
    expect(await namesOn("trash")).toEqual([first]);

    // Another click there is for the other one.
    await page.mouse.down();
    await page.mouse.up();
    await expect.poll(() => namesOn("trash")).toEqual([]);
  });

  test("a slow double click on what closes the viewer presses nothing under it", async ({
    page,
  }) => {
    const { cy, cysOther } = alone();
    const whileStill = await stillClock(page);

    await signIn(page, cy);

    const [first] = await cysOn("timeline");

    if (first === undefined) throw new Error("Cy has photos");

    await inTurn(3, async (number) => {
      const name = ["Back", "Unarchive", "Move to trash"][number - 1] ?? "";

      await cysOther.photos.assets.restore({ photoIds: [first.id] });
      await cysOther.photos.assets.archive({ photoIds: [first.id], archived: true });
      await page.goto("/photos/archive");
      await photos(page).first().click();
      await expect.poll(() => largeDrawn(page)).toBe(true);

      const button = viewer(page).getByRole("button", { name, exact: true });
      const { x = 0, y = 0 } = (await button.boundingBox()) ?? {};

      await whileStill(async ({ pass }) => {
        await page.mouse.click(x + 20, y + 20);
        await pass(350);
        await page.mouse.click(x + 20, y + 20, { clickCount: 2 });
      });
      await expect(viewer(page)).toHaveCount(0);
      await page.waitForTimeout(300);
      await expect(page).toHaveURL("/photos/archive");
    });
  });

  test("a drag of the mouse ends wherever its button comes up", async ({ page }) => {
    await openPhotos(page, alone().cy, CYS.length);
    await photos(page).nth(1).click();
    await expect.poll(() => largeDrawn(page)).toBe(true);

    const older = viewer(page).getByRole("button", { name: "Older photo" });
    const { x = 0, y = 0 } = (await older.boundingBox()) ?? {};

    // Down on a button of the stage, and up on the bar over it.
    await page.mouse.move(x + 30, y + 60);
    await page.mouse.down();
    await page.mouse.move(x + 20, 20, { steps: 5 });
    await page.mouse.up();
    await page.mouse.move(640, 400);
    await inTurn(3, () => page.keyboard.press("+"));
    await expect.poll(async () => (await zoomOf(page)).scale).toBeGreaterThan(3);

    const before = await zoomOf(page);

    await page.mouse.move(760, 460, { steps: 5 });
    expect(await zoomOf(page)).toEqual(before);
  });

  test("leaves a photo to itself once the mouse rests, until it moves", async ({ page }) => {
    await openPhotos(page, alone().cy, CYS.length);
    await photos(page).first().click();

    const bar = viewer(page)
      .locator("div[class*=bg-linear-to-b]")
      .filter({ has: page.getByRole("button", { name: "Back" }) });

    await page.mouse.move(640, 400);
    await expect(bar).toHaveCSS("opacity", "1");
    await expect(bar).toHaveCSS("opacity", "0", { timeout: 6000 });
    await page.mouse.move(600, 380);
    await expect(bar).toHaveCSS("opacity", "1");
  });

  test("stays on a photo that a change leaves in the list it is seen in", async ({ page }) => {
    const { cy, cysOther } = alone();
    const [first, second, third] = await cysOn("timeline");

    if (first === undefined || second === undefined || third === undefined) {
      throw new Error("Cy has more photos");
    }

    await signIn(page, cy);

    // One archived is among the favorites as before.
    await cysOther.photos.assets.favorite({ photoIds: [first.id, second.id], favorite: true });
    await page.goto("/photos/favorites");
    await photos(page).first().click();
    await isOpen(page, first.id);
    await viewer(page).getByRole("button", { name: "Archive" }).click();
    await expect(viewer(page).getByRole("button", { name: "Unarchive" })).toBeVisible();
    await isOpen(page, first.id);

    // One taken out of the archive joins the timeline that its address names.
    await cysOther.photos.assets.archive({ photoIds: [third.id], archived: true });
    await page.goto(`/photos/?photo=${third.id}`);
    await viewer(page).getByRole("button", { name: "Unarchive" }).click();
    await expect(viewer(page).getByRole("button", { name: "Archive", exact: true })).toBeVisible();
    await isOpen(page, third.id);
  });

  test("Ctrl+Z is for the change made last, also while it is on its way", async ({ page }) => {
    const socket = await holdSocket(page);

    await openPhotos(page, alone().cy, CYS.length);

    const [first = "", second = "", third = ""] = await namesOn("timeline");

    await page.locator(`[data-tile="${first}"]`).click();
    await isOpen(page, first);
    await viewer(page).getByRole("button", { name: "Move to trash" }).click();
    await isOpen(page, second);
    await expect(page.getByText("Photo moved to the trash")).toBeVisible();
    // Past the time of a double click.
    await page.waitForTimeout(600);

    socket.hold("changes");
    await viewer(page).getByRole("button", { name: "Move to trash" }).click();
    await isOpen(page, third);
    await expect.poll(socket.waiting).toBe(1);
    await page.keyboard.press("Control+z");
    await page.waitForTimeout(300);
    // Only the change itself waits: what takes it back can't go before it.
    expect(socket.waiting()).toBe(1);
    socket.release();
    await expect(page.locator(`[data-tile="${second}"]`)).toHaveCount(1);
    await expect.poll(() => namesOn("trash")).toEqual([first]);
    await page.waitForTimeout(500);
    expect(await namesOn("trash")).toEqual([first]);

    // A heart has no message, and Ctrl+Z is for it all the same.
    await viewer(page).getByRole("button", { name: "Favorite" }).click();
    await expect.poll(favorites).toEqual([third]);
    await page.keyboard.press("Control+z");
    await expect.poll(favorites).toEqual([]);
    expect(await namesOn("trash")).toEqual([first]);
    await page.keyboard.press("Control+z");
    await expect.poll(() => namesOn("trash")).toEqual([]);
  });

  test("Ctrl+Z held down undoes one change, and none whose time is over", async ({ page }) => {
    const { pass } = await quickClock(page);

    await openPhotos(page, alone().cy, CYS.length);

    const [first = "", second = "", third = ""] = await namesOn("timeline");
    const button = (name: string) => viewer(page).getByRole("button", { name });

    await page.locator(`[data-tile="${first}"]`).click();
    await isOpen(page, first);
    await button("Move to trash").click();
    await isOpen(page, second);
    await page.waitForTimeout(600);
    await button("Move to trash").click();
    await isOpen(page, third);
    await expect.poll(() => namesOn("trash")).toEqual([first, second]);

    await page.keyboard.down("Control");
    await hold(page, "z");
    await page.keyboard.up("Control");
    await expect.poll(() => namesOn("trash")).toEqual([first]);
    await page.waitForTimeout(500);
    expect(await namesOn("trash")).toEqual([first]);

    // A message is over after ten seconds, and so is a heart, which has none.
    await button("Favorite").click();
    await expect.poll(favorites).toEqual([third]);
    await pass(20);
    await expect(page.getByText("Photo moved to the trash")).toHaveCount(0);
    await page.keyboard.press("Control+z");
    await page.keyboard.press("Control+z");
    await page.waitForTimeout(500);
    expect(await favorites()).toEqual([third]);
    expect(await namesOn("trash")).toEqual([first]);
  });

  test("goes past the photos on their way out at the end of a list, on a slow line", async ({
    page,
  }) => {
    const socket = await holdSocket(page);

    await openPhotos(page, alone().cy, CYS.length);

    const [, second = "", third = "", fourth = ""] = await namesOn("timeline");
    const trash = viewer(page).getByRole("button", { name: "Move to trash" });

    await page.locator(`[data-tile="${third}"]`).click();
    await isOpen(page, third);
    socket.hold("changes");
    await trash.click();
    await isOpen(page, fourth);
    await page.waitForTimeout(600);
    await trash.click();
    await isOpen(page, second);
    await page.mouse.move(600, 300);
    await expect(viewer(page).getByRole("button", { name: "Older photo" })).toHaveCount(0);
    socket.release();
    await expect.poll(() => namesOn("trash")).toEqual([third, fourth]);
    await isOpen(page, second);
  });

  test("waits for the photo to go on to while its month is still loading", async ({ page }) => {
    const { newest, oldest, socket } = await leaveForUnloaded(page);

    await page.waitForTimeout(500);
    await expect(page).toHaveURL(`/photos/?photo=${newest}`);
    await expect(viewer(page)).toBeVisible();
    socket.release();
    await isOpen(page, oldest);
  });

  test("goes on from no photo a person came back to", async ({ page }) => {
    const { newest, oldest, socket } = await leaveForUnloaded(page);

    // It waits for the older photo, and the person goes there and back by the address meanwhile.
    await page.evaluate((id) => history.pushState(null, "", `?photo=${id}`), oldest);
    await expect(viewer(page).locator(`img[src*="/${newest}/"]`)).toHaveCount(0);
    await page.goBack();
    await expect(page).toHaveURL(`/photos/?photo=${newest}`);
    socket.release();
    await expect(page.locator(`[data-tile="${oldest}"]`)).toHaveCount(1);
    await expect(viewer(page).getByRole("button", { name: "Restore" })).toBeVisible();
    await page.waitForTimeout(500);
    await expect(page).toHaveURL(`/photos/?photo=${newest}`);
  });

  test("Ctrl+Z is not for a change whose message was swiped away", async ({ browser }) => {
    const { context, phone } = await openPhone(browser);

    await openPhotos(phone, alone().cy, CYS.length);

    const [first = "", second = ""] = await namesOn("timeline");

    await phone.locator(`[data-tile="${first}"]`).tap();
    await isOpen(phone, first);
    await viewer(phone).getByRole("button", { name: "Move to trash" }).tap();
    await isOpen(phone, second);

    const message = phone.getByText("Photo moved to the trash");

    // Once it has come in, and moves no more.
    await message.click({ trial: true });

    const { x = 0, y = 0 } = (await message.boundingBox()) ?? {};
    const finger = await fingerOn(phone);

    await finger.drag([x + 20, y + 8], [x + 20, y + 78]);
    await expect(message).toHaveCount(0);
    await phone.keyboard.press("Control+z");
    await phone.waitForTimeout(500);
    expect(await namesOn("trash")).toEqual([first]);
    await context.close();
  });

  test("a heart turned on and off again is off, however slow the line", async ({ page }) => {
    const socket = await holdSocket(page);

    await openPhotos(page, alone().cy, CYS.length);

    const [first = ""] = await namesOn("timeline");

    await page.locator(`[data-tile="${first}"]`).click();
    await isOpen(page, first);

    const heart = viewer(page).getByRole("button", { name: "Favorite" });

    socket.hold("changes");
    await heart.click();
    await heart.click();
    await expect.poll(socket.waiting).toBeGreaterThan(0);
    socket.release();
    await page.waitForTimeout(500);
    expect(await favorites()).toEqual([]);
    await heart.click();
    await expect.poll(favorites).toEqual([first]);

    // Ctrl+Z asks for something too: off by it, and on again by the press after it.
    socket.hold("changes");
    await heart.click();
    await page.keyboard.press("Control+z");
    await heart.click();
    await page.keyboard.press("Control+z");
    await expect.poll(socket.waiting).toBeGreaterThan(0);
    socket.release();
    await page.waitForTimeout(1000);
    expect(await favorites()).toEqual([first]);
    await expect(page.getByText("changed since")).toHaveCount(0);
  });

  test("takes back only what a change did, though the page knew no better", async ({ page }) => {
    const { cy, cysOther } = alone();
    const socket = await holdSocket(page);

    await openPhotos(page, cy, CYS.length);

    const [first, second] = await namesOn("timeline");

    if (first === undefined || second === undefined) throw new Error("Cy has more photos");

    await photos(page).first().hover();
    await page.getByRole("checkbox").first().click();
    await photos(page).nth(1).click();

    // Another device trashes one of the two, and the page hears of it too late.
    socket.hold("answers");
    await cysOther.photos.assets.trash({ photoIds: [first] });
    await expect.poll(socket.waiting).toBeGreaterThan(0);
    await page.getByRole("button", { name: "Move to trash" }).click();
    await expect.poll(() => namesOn("trash")).toHaveLength(2);
    socket.release();
    await expect(page.getByText("Photo moved to the trash", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Undo" }).click();
    await expect.poll(() => namesOn("trash")).toEqual([first]);
    await page.waitForTimeout(500);
    expect(await namesOn("trash")).toEqual([first]);
  });

  test("puts back in the trash only what is still where it was restored to", async ({ page }) => {
    const { cy, cysOther } = alone();
    const [first, second] = await namesOn("timeline");

    if (first === undefined || second === undefined) throw new Error("Cy has more photos");

    await cysOther.photos.assets.trash({ photoIds: [first, second] });
    await signIn(page, cy);
    await page.goto("/photos/trash");
    await photos(page).first().hover();
    await page.getByRole("checkbox").first().click();
    await photos(page).nth(1).click();
    await page.getByRole("button", { name: "Restore" }).click();
    await expect(page.getByText("2 photos restored")).toBeVisible();
    await cysOther.photos.assets.archive({ photoIds: [first], archived: true });
    await page.getByRole("button", { name: "Undo" }).click();
    await expect(page.getByText("1 photo changed since, so it stays as it is")).toBeVisible();
    expect(await namesOn("trash")).toEqual([second]);
    expect(await namesOn("archive")).toEqual([first]);
  });

  test("lets a selection go with the last photo of its screen", async ({ page }) => {
    const { cy, cysOther } = alone();
    const [first] = await namesOn("timeline");

    if (first === undefined) throw new Error("Cy has photos");

    await cysOther.photos.assets.archive({ photoIds: [first], archived: true });
    await signIn(page, cy);
    await page.goto("/photos/archive");
    await photos(page).first().hover();
    await page.getByRole("checkbox").first().click();
    await expect(page.getByRole("toolbar", { name: "Selection" })).toBeVisible();
    await cysOther.photos.assets.archive({ photoIds: [first], archived: false });
    await expect(page.getByText("Nothing archived")).toBeVisible();
    await expect(page.getByRole("toolbar", { name: "Selection" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Trash" })).toBeVisible();
  });

  test("leaves nothing of a swipe behind when the viewer closes under it", async ({ browser }) => {
    const { context, phone } = await openPhone(browser);
    const whileStill = await stillClock(phone);

    await openPhotos(phone, alone().cy, CYS.length);

    const [, second = ""] = await namesOn("timeline");

    await phone.locator(`[data-tile="${second}"]`).tap();
    await isOpen(phone, second);

    const finger = await fingerOn(phone);

    // Back before the next photo is in its place.
    await finger.drag([340, 450], [60, 455], REST);
    await phone.waitForTimeout(100);
    await phone.evaluate(() => history.back());
    await expect(viewer(phone)).toHaveCount(0);
    await phone.waitForTimeout(300);
    await expect(phone).toHaveURL("/photos/");

    // Pulled down to close, and opened again while it fades out.
    await phone.locator(`[data-tile="${second}"]`).tap();
    await isOpen(phone, second);
    await finger.drag([200, 300], [205, 640], REST);
    await expect(phone).toHaveURL("/photos/");
    await phone.evaluate(() => history.forward());
    await isOpen(phone, second);
    await expect
      .poll(async () => (await viewer(phone).locator('[aria-hidden="false"]').boundingBox())?.y)
      .toBe(0);

    // A second press of the way back goes no further back.
    await whileStill(() => viewer(phone).getByRole("button", { name: "Back" }).dblclick());
    await expect(viewer(phone)).toHaveCount(0);
    await phone.waitForTimeout(300);
    await expect(phone).toHaveURL("/photos/");
    await context.close();
  });

  test("the sides of a phone's photo take a press, and a swipe from there", async ({ browser }) => {
    const { context, phone } = await openPhone(browser);

    await openPhotos(phone, alone().cy, CYS.length);

    const [first = "", second = "", third = ""] = await namesOn("timeline");

    await phone.locator(`[data-tile="${first}"]`).tap();
    await isOpen(phone, first);

    const older = viewer(phone).getByRole("button", { name: "Older photo" });
    const { x = 0, y = 0, width = 0, height = 0 } = (await older.boundingBox()) ?? {};
    const [midX, midY] = [x + width / 2, y + height / 2];

    await phone.touchscreen.tap(midX, midY);
    await isOpen(phone, second);

    // The press turned the photo and did no more: a tap beside it hides the controls.
    const bar = viewer(phone).getByRole("button", { name: "Details", exact: true });

    await expect(bar).toBeVisible();

    const finger = await fingerOn(phone);

    await finger.drag([midX, midY], [midX - 280, midY + 5]);
    await isOpen(phone, third);
    await phone.waitForTimeout(400);
    await isOpen(phone, third);
    await context.close();
  });

  test("changes the photo in the middle after the mouse zoomed, moved, and turned", async ({
    page,
  }) => {
    await openPhotos(page, alone().cy, CYS.length);

    const [first = "", second = "", third = ""] = await namesOn("timeline");
    const button = (name: string) => viewer(page).getByRole("button", { name, exact: true });

    /** Zooms in with the wheel, and moves the photo until its corner is in the middle. */
    const moveAbout = async (): Promise<void> => {
      await page.mouse.move(640, 360);
      await page.keyboard.down("Control");
      await inTurn(3, () => page.mouse.wheel(0, -60));
      await page.keyboard.up("Control");
      await expect.poll(async () => (await zoomOf(page)).scale).toBeGreaterThan(2);
      await page.mouse.down();
      await page.mouse.move(100, 60, { steps: 4 });
      await page.mouse.up();
      expect((await zoomOf(page)).x).toBeLessThan(-100);
    };

    await page.locator(`[data-tile="${third}"]`).click();
    await isOpen(page, third);
    await moveAbout();
    await button("Newer photo").click();
    await isOpen(page, second);
    expect(await zoomOf(page)).toEqual({ scale: 1, x: 0, y: 0 });
    await moveAbout();
    await button("Move to trash").click();
    await isOpen(page, third);
    expect(await zoomOf(page)).toEqual({ scale: 1, x: 0, y: 0 });

    await page.getByRole("button", { name: "Undo" }).click();
    await expect(photos(page)).toHaveCount(CYS.length);
    await button("Newer photo").click();
    await isOpen(page, second);
    expect(await zoomOf(page)).toEqual({ scale: 1, x: 0, y: 0 });

    // One that goes elsewhere leaves the viewer on it, and the next press turns from its place.
    await alone().cysOther.photos.assets.trash({ photoIds: await namesOf([second]) });
    await expect(button("Restore")).toBeVisible();
    await button("Newer photo").click();
    await isOpen(page, first);
    await button("Older photo").click();
    await isOpen(page, third);
    await button("Favorite").click();
    await expect(
      viewer(page).getByRole("button", { name: "Favorite", pressed: true }),
    ).toBeVisible();
    await expect.poll(favorites).toEqual([third]);
    expect(await namesOn("trash")).toEqual([second]);
  });

  test("loads the open photo's picture first, and none for a photo passed by", async ({ page }) => {
    await openPhotos(page, alone().cy, CYS.length);

    const ids = await namesOn("timeline");
    const [first = "", second = "", third = "", fourth = ""] = ids;
    const asked: Array<string> = [];
    const stopped: Array<string> = [];
    const answers = new Map<string, () => Promise<void>>();

    page.on("requestfailed", (request) => stopped.push(photoIn(request.url())));
    await page.route("**/photos/image/*/*/preview/**", (route) => {
      const id = photoIn(route.request().url());

      asked.push(id);
      answers.set(id, () => route.continue());
    });

    /** What the browser is told of the pictures of the open photo, or of those beside it. */
    const priorities = (isOpenOne: boolean): Promise<ReadonlyArray<string>> =>
      viewer(page)
        .locator(`[aria-hidden="${!isOpenOne}"] > [data-slot="photo"] img`)
        .evaluateAll((images: ReadonlyArray<HTMLImageElement>) => [
          ...new Set(images.map(({ fetchPriority }) => fetchPriority)),
        ]);

    await photos(page).first().click();
    await expect.poll(() => asked).toEqual([first]);
    expect(await priorities(true)).toEqual(["high"]);

    await inTurn(ids.length - 1, async (number) => {
      await page.keyboard.press("ArrowRight");
      await expect.poll(() => asked.at(-1)).toBe(ids[number]);
    });

    await expect.poll(() => stopped).toEqual([first, second, third]);
    expect(asked).toEqual([first, second, third, fourth]);

    // The one beside it has its turn once the open one is drawn.
    await answers.get(fourth)?.();
    await expect.poll(() => largeDrawn(page)).toBe(true);
    await expect.poll(() => asked).toEqual([first, second, third, fourth, third]);
    expect(await priorities(true)).toEqual(["high"]);
    expect(await priorities(false)).toEqual(["auto"]);
  });

  test("tries a picture a few times, and anew once there is a reason to", async ({ page }) => {
    /** How each photo's small picture fails, for as long as the trouble lasts. */
    const troubles = ["missing", "busy", "broken", "hung"] as const;
    const ids = await namesOn("timeline");
    const clock = await quickClock(page, (address) => photoIn(address) === ids[3]);

    await signIn(page, alone().cy);

    const asked = new Map<string, number>(ids.map((id) => [id, 0]));
    let isTrouble = true;

    await page.route("**/photos/image/*/*/thumb/**", async (route) => {
      const id = photoIn(route.request().url());
      const trouble = troubles[ids.findIndex((each) => each === id)];
      const isHead = route.request().method() === "HEAD";

      if (!isHead) asked.set(id, (asked.get(id) ?? 0) + 1);

      // The server is sure of a file whose answers break off on the way.
      if (!isTrouble || (isHead && trouble === "broken")) await route.continue();
      else if (trouble === "missing") await route.fulfill({ status: 404 });
      else if (trouble === "busy") await route.fulfill({ status: 503 });
      else if (trouble === "broken") await route.abort("connectionreset");
    });

    const drawn = async (): Promise<ReadonlyArray<string>> =>
      page.locator("[data-tile]").evaluateAll((tiles) =>
        tiles.flatMap((tile) => {
          const isDrawn = (tile.querySelector("img")?.naturalWidth ?? 0) > 0;

          return isDrawn && tile instanceof HTMLElement ? [tile.dataset["tile"] ?? ""] : [];
        }),
      );

    await page.goto("/photos/");
    await expect(photos(page)).toHaveCount(CYS.length);

    const tries = [4, 7, 3, 4];

    await triesOver(clock, asked, { tries, left: thumbs(page) });
    // None is asked for any more, and none is still on its way.
    await clock.pass(300);
    expect([...asked.values()]).toEqual(tries);
    expect(await drawn()).toEqual([]);

    isTrouble = false;
    await page.context().setOffline(true);
    await page.context().setOffline(false);
    await expect.poll(drawn).toEqual(ids);
    expect([...asked.values()]).toEqual(tries.map((count) => count + 1));
  });

  test("asks no more why a picture failed once it has left the page", async ({ page }) => {
    const asking = new Set<Request>();
    const ended = new Set<Request>();

    page.on("requestfailed", (request) => ended.add(request));
    await signIn(page, alone().cy);
    await page.route("**/photos/image/*/*/thumb/**", async (route) => {
      if (route.request().method() === "HEAD") asking.add(route.request());
      else await route.fulfill({ status: 404 });
    });
    await page.goto("/photos/");
    await expect.poll(() => asking.size).toBe(CYS.length);
    expect(ended.size).toBe(0);
    await page.getByRole("link", { name: "Trash" }).first().click();
    await expect.poll(() => [...asking].every((request) => ended.has(request))).toBe(true);
  });

  for (const back of ["the connection", "the person"] as const) {
    test(`tries a picture anew when ${back} alone is back`, async ({ page }) => {
      const clock = await quickClock(page);
      const asked = new Map<string, number>();
      let isTrouble = true;

      await signIn(page, alone().cy);
      await page.route("**/photos/image/*/*/thumb/**", async (route) => {
        const id = photoIn(route.request().url());

        if (route.request().method() !== "HEAD") asked.set(id, (asked.get(id) ?? 0) + 1);

        if (isTrouble) await route.fulfill({ status: 404 });
        else await route.continue();
      });
      await page.goto("/photos/");
      await expect(photos(page)).toHaveCount(CYS.length);
      await triesOver(clock, asked, { tries: [4, 4, 4, 4], left: thumbs(page) });
      isTrouble = false;
      await clock.pass(60);
      expect([...asked.values()]).toEqual([4, 4, 4, 4]);

      if (back === "the connection") {
        await clock.cutOff();
        await clock.pass(30);
      } else {
        // The browser says no more than this when a person looks at a page again.
        await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      }

      await expect.poll(() => allDrawn(page)).toBe(true);
      await clock.pass(60);
      expect([...asked.values()]).toEqual([5, 5, 5, 5]);
    });
  }

  for (const trouble of ["fails", "hangs"] as const) {
    test(`tries a picture anew after a return as its last try ${trouble}`, async ({ page }) => {
      const asked = new Map<string, number>();
      const { pass, passUntil } = await quickClock(page, () => trouble === "hangs");

      // All pictures are at their last try at once, so the return is before one's end, right as
      // another's, and after a third's.
      await page.addInitScript((what) => {
        const ends = new Map<string, number>();

        const onEnd = (target: EventTarget | null): void => {
          const id =
            target instanceof HTMLImageElement ? target.closest("[data-tile]")?.outerHTML : null;

          const name = /data-tile="(?<id>[^"]+)"/u.exec(id ?? "")?.groups?.["id"];

          if (name === undefined) return;

          ends.set(name, (ends.get(name) ?? 0) + 1);

          const last = [...ends.values()].filter((count) => count === 4).length;

          if (last === 2 && ends.get(name) === 4) window.dispatchEvent(new Event("online"));
        };

        if (what === "fails")
          window.addEventListener("error", (event) => onEnd(event.target), true);
        else {
          new MutationObserver((changes) => {
            for (const { target } of changes) {
              if (target instanceof HTMLImageElement && !target.hasAttribute("src")) onEnd(target);
            }
          }).observe(document, { subtree: true, attributeFilter: ["src"] });
        }
      }, trouble);
      await signIn(page, alone().cy);
      await page.route("**/photos/image/*/*/thumb/**", async (route) => {
        const id = photoIn(route.request().url());
        const isHead = route.request().method() === "HEAD";

        if (!isHead) asked.set(id, (asked.get(id) ?? 0) + 1);

        if (isHead) await route.fulfill({ status: 404 });
        else if ((asked.get(id) ?? 0) > 4) await route.continue();
        else if (trouble === "fails") await route.fulfill({ status: 404 });
      });
      await page.goto("/photos/");
      await expect(photos(page)).toHaveCount(CYS.length);
      await expect.poll(() => asked.size).toBe(CYS.length);
      await passUntil(() => [...asked.values()].every((count) => count > 4));
      await expect.poll(() => allDrawn(page)).toBe(true);
      await pass(60);
      expect([...asked.values()]).toEqual([5, 5, 5, 5]);
    });
  }

  test("draws a large picture that broke off once its photo is opened", async ({ page }) => {
    const clock = await quickClock(page);

    await openPhotos(page, alone().cy, CYS.length);

    const [first = "", second = ""] = await namesOn("timeline");
    const asked = new Map([[second, 0]]);
    let isBroken = true;

    await page.route(`**/photos/image/${second}/*/preview/**`, async (route) => {
      const isHead = route.request().method() === "HEAD";

      if (!isHead) asked.set(second, (asked.get(second) ?? 0) + 1);

      if (isHead || !isBroken) await route.continue();
      else await route.abort("connectionreset");
    });

    // Beside the open one it has all its tries, and they come to nothing.
    await page.locator(`[data-tile="${first}"]`).click();
    await expect.poll(() => largeDrawn(page)).toBe(true);
    await triesOver(clock, asked, {
      tries: [3],
      left: viewer(page).locator(`img[src*="/${second}/"][src*="/preview/"]`),
    });
    await clock.pass(60);
    expect([...asked.values()]).toEqual([3]);
    isBroken = false;
    await page.keyboard.press("ArrowRight");
    await isOpen(page, second);
  });

  test("gives a photo's own file more time than a picture made of it", async ({ page }) => {
    const { pass } = await quickClock(page, isOriginal);
    const asked: Array<() => Promise<void>> = [];
    let stopped = 0;

    page.on("requestfailed", (request) => void (stopped += isOriginal(request.url()) ? 1 : 0));
    await page.route("**/photos/image/*/*/original/**", (route) => {
      asked.push(() => route.continue());
    });
    await openPhotos(page, alone().cy, CYS.length);
    await photos(page).first().click();
    await expect.poll(() => largeDrawn(page)).toBe(true);
    await inTurn(2, () => page.keyboard.press("+"));
    await expect.poll(() => asked.length).toBe(1);

    // A picture has thirty seconds.
    await pass(120);
    expect([asked.length, stopped]).toEqual([1, 0]);
    await asked[0]?.();
    await expect
      .poll(() =>
        viewer(page)
          .locator('img[src*="/original/"]')
          .evaluate((image: HTMLImageElement) => image.naturalWidth),
      )
      .toBeGreaterThan(0);
  });

  test("saves a photo though the pass of its page ran out", async ({ page }) => {
    const { cy } = alone();
    const { stack: running } = home();

    await signIn(page, cy);
    await shortenPasses(page, running, await userIdOf(running, cy), { count: 1, lifetimeMs: 6000 });
    await page.goto("/photos/");
    await photos(page).first().click();
    await expect.poll(() => largeDrawn(page)).toBe(true);
    await page.waitForTimeout(7000);

    const saving = page.waitForEvent("download");

    await page.mouse.move(400, 300);
    await viewer(page).getByRole("link", { name: "Download" }).click();

    const saved = await saving;

    expect(saved.suggestedFilename()).toBe(CYS[0]);
    expect(await saved.failure()).toBeNull();
  });

  test("says when the viewer's code didn't load, and loads it again", async ({ page }) => {
    await signIn(page, alone().cy);
    await page.route("**/viewer/viewer.tsx*", (route) => route.abort());
    await page.goto("/photos/");
    await photos(page).first().click();
    await expect(page.getByRole("alert")).toContainText("Some photos didn't load");
    await page.unroute("**/viewer/viewer.tsx*");
    await page.getByRole("button", { name: "Try again" }).click();
    await expect.poll(() => largeDrawn(page)).toBe(true);
    await expect(page.getByRole("alert")).toHaveCount(0);
  });

  test("changes one photo for one press, held or doubled", async ({ page }) => {
    const whileStill = await stillClock(page);

    await openPhotos(page, alone().cy, CYS.length);
    await photos(page).first().click();

    const [, second] = await photos(page).all();
    const next = second === undefined ? "" : await idOf(second);

    await viewer(page).getByRole("button", { name: "Move to trash" }).focus();
    await hold(page, "Enter");
    await expect(page).toHaveURL(`/photos/?photo=${next}`);
    await expect(photos(page)).toHaveCount(CYS.length - 1);

    // Past the time in which another press would be the second half of a double click.
    await page.waitForTimeout(600);
    await whileStill(() => viewer(page).getByRole("button", { name: "Archive" }).dblclick());
    await expect(photos(page)).toHaveCount(CYS.length - 2);

    // What a second change would have sent has had the time to arrive.
    await page.waitForTimeout(1000);
    expect(await cysOn("timeline")).toHaveLength(CYS.length - 2);
    expect(await cysOn("archive")).toHaveLength(1);

    await viewer(page).getByRole("button", { name: "Move to trash" }).click();
    await expect(photos(page)).toHaveCount(1);
    await page.goto("/photos/trash");
    await photos(page).first().click();
    await whileStill(() => viewer(page).getByRole("button", { name: "Restore" }).dblclick());
    await expect(photos(page)).toHaveCount(1);
    await page.waitForTimeout(1000);
    expect(await cysOn("trash")).toHaveLength(1);
  });

  test("the keyboard keeps its place in the viewer, and undoes without leaving it", async ({
    page,
  }) => {
    const whileStill = await stillClock(page);

    await openPhotos(page, alone().cy, CYS.length);
    await photos(page).first().focus();
    await page.keyboard.press("Enter");
    await expect(viewer(page)).toBeVisible();

    await viewer(page).getByRole("button", { name: "Details", exact: true }).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Close details" }).focus();
    await page.keyboard.press("Enter");
    await expect(details(page)).toHaveCount(0);
    await expect(viewer(page)).toBeFocused();

    // Escape closes the details, and held it closes no more than them.
    await page.keyboard.press("i");
    await expect(details(page)).toBeVisible();
    await hold(page, "Escape");
    await expect(details(page)).toHaveCount(0);
    // Longer than the viewer takes to fade out.
    await page.waitForTimeout(500);
    await expect(viewer(page)).toBeFocused();

    const older = viewer(page).getByRole("button", { name: "Older photo" });
    const newer = viewer(page).getByRole("button", { name: "Newer photo" });

    await older.focus();
    await inTurn(CYS.length - 1, () => page.keyboard.press("Enter"));
    await expect(older).toHaveCount(0);
    await expect(viewer(page)).toBeFocused();
    await newer.focus();
    await inTurn(CYS.length - 1, () => page.keyboard.press("Enter"));
    await expect(newer).toHaveCount(0);
    await expect(viewer(page)).toBeFocused();

    await viewer(page).getByRole("button", { name: "Move to trash" }).focus();

    const takeBack = page.getByRole("button", { name: "Undo" });

    await whileStill(async ({ pass, until }) => {
      await page.keyboard.press("Enter");
      await until(
        async () => (await takeBack.isVisible()) && (await photos(page).count()) === CYS.length - 1,
      );
      // Longer than a message stays that can't be answered.
      await pass(7000);
      await expect(takeBack).toBeVisible();
      await page.keyboard.press("Control+z");
    });
    await expect(photos(page)).toHaveCount(CYS.length);
    await expect(page.getByRole("button", { name: "Undo" })).toHaveCount(0);
    await expect(viewer(page)).toBeVisible();

    const open = new URL(page.url()).searchParams.get("photo");

    await page.keyboard.press("Escape");
    await expect(viewer(page)).toHaveCount(0);
    await expect(page.locator(`[data-tile="${open}"]`)).toBeFocused();
  });

  test("says that photos are gone when the trash was emptied before Undo", async ({ page }) => {
    const { cy, cysOther } = alone();

    await openPhotos(page, cy, CYS.length);

    const [first, second, ...rest] = await namesOn("timeline");

    if (first === undefined || second === undefined) throw new Error("Cy has more photos");

    // One more, which Undo can still bring back.
    await photos(page).first().hover();
    await page.getByRole("checkbox").first().click();
    await photos(page).nth(1).click();
    await page.getByRole("button", { name: "Move to trash" }).click();
    await expect(page.getByText("2 photos moved to the trash")).toBeVisible();
    await cysOther.photos.assets.restore({ photoIds: [second] });
    expect(await cysOther.photos.trash.empty({ confirm: true })).toEqual({ photos: 1 });
    await expect.poll(() => namesOn("trash")).toEqual([]);
    await cysOther.photos.assets.trash({ photoIds: [second] });

    await page.getByRole("button", { name: "Undo" }).click();
    await expect(page.getByText("1 photo is gone")).toBeVisible();
    await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
    await expect(photos(page)).toHaveCount(CYS.length - 1);
    expect(await namesOn("timeline")).toEqual([second, ...rest]);
    expect(await namesOn("trash")).toEqual([]);
  });

  test("a restore taken back while the trash is emptied keeps the photo in it", async ({
    page,
  }) => {
    const { cy, cysOther } = alone();
    const [first, second, ...rest] = await namesOn("timeline");

    if (first === undefined || second === undefined) throw new Error("Cy has more photos");

    await cysOther.photos.assets.trash({ photoIds: [first, second] });
    await signIn(page, cy);
    await page.goto("/photos/trash");
    await photos(page).first().click();
    await isOpen(page, first);
    await viewer(page).getByRole("button", { name: "Restore" }).click();
    await expect(page.getByText("Photo restored")).toBeVisible();
    await isOpen(page, second);

    // The photo the viewer went on to is deleted under it. The other is put there after the emptying,
    // though its purge may still run.
    await cysOther.photos.trash.empty({ confirm: true });
    await page.keyboard.press("Control+z");
    await expect(page.getByRole("heading", { name: "This photo is gone" })).toBeVisible();
    await expect.poll(() => namesOn("timeline")).toEqual(rest);
    await expect.poll(() => namesOn("trash")).toEqual([first]);
    await page.waitForTimeout(1000);
    expect(await namesOn("trash")).toEqual([first]);

    await page.keyboard.press("Escape");
    await expect(viewer(page)).toHaveCount(0);
    await expect(photos(page)).toHaveCount(1);
  });

  test("offers nothing on a photo that someone lends in an album", async ({ browser }) => {
    const { cysOther } = alone();
    const { bo, stack: running } = home();
    const [lent] = await namesOn("timeline");

    if (lent === undefined) throw new Error("Cy has photos");

    const { albumId } = await cysOther.photos.albums.create({ name: "Trip" });

    await cysOther.photos.albums.addPhotos({ albumId, photoIds: [lent] });
    await cysOther.photos.albums.share({ albumId, principal: { kind: "household" } });

    const platform = await signInClient(running, bo);

    try {
      const shown = await platform.photos.assets.get({ photoId: lent, albumId });

      // The server says that it is not Bo's to change, and refuses what the page does not offer.
      expect([shown.seenIn, shown.inVault]).toEqual(["album", false]);
      await expect(platform.photos.assets.trash({ photoIds: [lent] })).rejects.toThrow();

      const context = await browser.newContext();
      const page = await context.newPage();

      await openPhotos(page, bo, LIBRARY_FILES.length);
      await expect(page.locator(`[data-tile="${lent}"]`)).toHaveCount(0);
      await page.goto(`/photos/?photo=${lent}`);
      await expect(page.getByRole("heading", { name: "This photo is gone" })).toBeVisible();

      await expect(
        viewer(page).getByRole("button", { name: /Move to trash|Archive|Favorite|Restore/u }),
      ).toHaveCount(0);

      await context.close();
    } finally {
      await platform.dispose();
    }

    expect(await namesOn("timeline")).toContain(lent);
  });

  test("takes back what it still can once a photo was changed elsewhere", async ({ page }) => {
    const { cy, cysOther } = alone();

    await openPhotos(page, cy, CYS.length);

    const [first, second] = await namesOn("timeline");

    if (first === undefined || second === undefined) throw new Error("Cy has more photos");

    await photos(page).first().hover();
    await page.getByRole("checkbox").first().click();
    await photos(page).nth(1).click();
    await page.getByRole("button", { name: "Archive", exact: true }).click();
    await expect(page.getByText("2 photos archived")).toBeVisible();
    await cysOther.photos.assets.trash({ photoIds: [first] });
    await page.getByRole("button", { name: "Undo" }).click();
    await expect(page.getByText("1 photo changed since, so it stays as it is")).toBeVisible();
    await expect(page.locator(`[data-tile="${second}"]`)).toBeVisible();
    await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
    expect(await namesOn("trash")).toEqual([first]);
  });

  test("acts on the selected photos as they are by now", async ({ page }) => {
    const { cy, cysOther } = alone();

    await openPhotos(page, cy, CYS.length);

    const [first] = await namesOn("timeline");

    if (first === undefined) throw new Error("Cy has photos");

    await photos(page).first().hover();
    await page.getByRole("checkbox").first().click();
    await photos(page).nth(1).click();
    await cysOther.photos.assets.favorite({ photoIds: [first], favorite: true });
    await expect(photos(page).first()).toHaveAccessibleName(/^Favorite photo/u);
    await page.getByRole("button", { name: "Add to favorites" }).click();
    await expect(page.getByText("Photo added to favorites")).toBeVisible();
    await page.getByRole("button", { name: "Undo" }).click();
    await expect(photos(page).nth(1)).toHaveAccessibleName(/^Photo/u);
    await expect(photos(page).first()).toHaveAccessibleName(/^Favorite photo/u);
  });
});

/** How the open photo is drawn: how much larger than whole, and how far off the middle. */
const zoomOf = (page: Page): Promise<{ scale: number; x: number; y: number }> =>
  viewer(page)
    .locator('[aria-hidden="false"] [data-slot="photo"]')
    .evaluate((photo) => {
      const { a, e, f } = new DOMMatrix(getComputedStyle(photo).transform);

      return { scale: a, x: e, y: f };
    });

test("the arrows move a photo that is zoomed into, and turn one shown whole", async ({ page }) => {
  await openPhotos(page, home().ada, ADAS.length);
  await tileOf(page, TOLD_FILE).click();
  await expect.poll(() => largeDrawn(page)).toBe(true);

  const { href } = new URL(page.url());

  await inTurn(3, () => page.keyboard.press("+"));
  await expect.poll(async () => (await zoomOf(page)).scale).toBeGreaterThan(3);
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowDown");
  await expect.poll(async () => (await zoomOf(page)).x).toBeLessThan(-100);
  expect((await zoomOf(page)).y).toBeLessThan(-50);
  await inTurn(2, () => page.keyboard.press("ArrowLeft"));
  await inTurn(2, () => page.keyboard.press("ArrowUp"));
  await expect.poll(async () => (await zoomOf(page)).x).toBeGreaterThan(100);
  expect((await zoomOf(page)).y).toBeGreaterThan(50);

  // Past its edge too, where there is no more of it to see.
  await inTurn(12, () => page.keyboard.press("ArrowRight"));
  expect(page.url()).toBe(href);

  await inTurn(3, () => page.keyboard.press("-"));
  await expect.poll(async () => (await zoomOf(page)).scale).toBe(1);
  await page.keyboard.press("ArrowRight");
  await expect(page).not.toHaveURL(href);
});

test("says a video can't play that has a tone alone, and plays its copy once there is one", async ({
  page,
}) => {
  const { ada, server, stack: running } = home();
  const undrawn = `${server.root}/../undrawn.mp4`;
  const other = await signInClient(running, ada);
  let hasCopy = false;

  await drawUndrawnVideo(undrawn);
  await signIn(page, ada);

  // As the server tells of a video whose copy is not made.
  await page.routeWebSocket("**/sync", (route) => {
    const core = route.connectToServer();

    route.onMessage((message) => core.send(message));
    core.onMessage((message) =>
      route.send(
        hasCopy ? message : message.toString().replaceAll(/"play":"[^"]+"/gu, '"play":null'),
      ),
    );
  });
  await page.route("**/photos/image/*/*/original/**", (route) =>
    route.fulfill({ path: undrawn, contentType: "video/mp4" }),
  );

  try {
    await page.goto("/photos/");
    await tileOf(page, "VID_20240716_120000.mp4").click();
    await expect(viewer(page).getByText("This video can't play here")).toBeVisible();
    // Space plays none of its tone either.
    await page.keyboard.press("Space");
    await page.waitForTimeout(500);
    expect(await place(page)).toBe(0);
    await expect(page.locator("video")).toBeHidden();
    await expect(viewer(page).getByRole("link", { name: "Download" })).toHaveCount(2);

    const { page: rows } = await readTimeline(running, ada);
    const photoIds = rowsNamed({ page: rows.filter(({ kind }) => kind === "video") });

    // Any change of the video has the server tell of it again.
    hasCopy = true;
    await other.photos.assets.favorite({ photoIds, favorite: true });
    await hasBegun(page, 0.5);
    await expect(viewer(page).getByText("This video can't play here")).toHaveCount(0);
    await other.photos.assets.favorite({ photoIds, favorite: false });
  } finally {
    await other.dispose();
  }
});

const isPaused = (page: Page): Promise<boolean> =>
  page.locator("video").evaluate((film: HTMLVideoElement) => film.paused);

test("plays and pauses a video with Space, a click, and its button", async ({ page }) => {
  await openPhotos(page, home().ada, ADAS.length);
  await tileOf(page, "VID_20240716_120000.mp4").click();
  await hasBegun(page, 0.3);

  const presses = [
    () => page.keyboard.press("Space"),
    () => page.mouse.click(640, 300),
    () =>
      viewer(page)
        .getByRole("button", { name: /^(?:Pause|Play)$/u })
        .click(),
  ];

  await inTurn(presses.length, async (number) => {
    const press = presses[number - 1];

    // Two clicks as close as a double click would zoom.
    await page.waitForTimeout(400);
    await press?.();
    await expect.poll(() => isPaused(page)).toBe(true);

    const at = await place(page);

    await page.waitForTimeout(400);
    expect(await place(page)).toBe(at);
    await press?.();
    await expect.poll(() => isPaused(page)).toBe(false);
    await expect.poll(() => place(page)).toBeGreaterThan(at);
  });
});

test("Play loads a video again that was missing for too long", async ({ page }) => {
  const { pass, passUntil } = await quickClock(page);

  await openPhotos(page, home().ada, ADAS.length);

  let asked = 0;
  let isMissing = true;

  await page.route("**/photos/image/*/*/play/**", async (route) => {
    if (route.request().method() === "GET") asked += 1;

    if (isMissing) await route.fulfill({ status: 404 });
    else await route.continue();
  });

  await tileOf(page, "VID_20240716_120000.mp4").click();
  await expect.poll(() => asked).toBe(1);
  await passUntil(() => asked >= 4);
  await pass(60);
  expect(asked).toBe(4);

  isMissing = false;
  await page.mouse.move(600, 300);
  await viewer(page).getByRole("button", { name: "Play" }).click();
  await hasBegun(page, 0.3);
});

test("lets go of a paused video that is stuck, and plays it on from its place", async ({
  page,
}) => {
  const { ada, stack: running } = home();
  // Some seconds of it, which is more than the browser needs to start.
  const server = await startStuckServer(running.mediaUrl, 6_000_000);

  try {
    const { pass, passUntil } = await quickClock(page, (address) => address.includes("/play/"));

    await openPhotos(page, ada, ADAS.length);
    await page.route(`${running.mediaUrl}/photos/image/*/*/play/**`, (route) => {
      const { pathname, search } = new URL(route.request().url());

      return route.fulfill({
        status: 307,
        headers: { location: `${server.url}${pathname}${search}` },
      });
    });
    await tileOf(page, "VID_20240716_120000.mp4").click();
    await hasBegun(page, 1);
    await page.keyboard.press("Space");
    await expect.poll(() => isPaused(page)).toBe(true);

    const at = await place(page);

    expect(server.open()).toBe(1);
    await passUntil(() => server.open() === 0);

    const seek = viewer(page).getByRole("slider", { name: "Seek" });

    expect(Number(await seek.getAttribute("aria-valuenow"))).toBeCloseTo(at, 0);

    // It stays let go until the person plays it.
    await pass(120);
    expect(server.open()).toBe(0);

    // The sound and the place are the person's to set all the same.
    await page.keyboard.press("m");
    await expect(viewer(page).getByRole("button", { name: "Unmute" })).toBeVisible();
    await page.keyboard.press("m");
    await expect(viewer(page).getByRole("button", { name: "Mute", exact: true })).toBeVisible();
    await seek.focus();
    await page.keyboard.press("ArrowRight");

    const to = Number(await seek.getAttribute("aria-valuenow"));

    expect(to).toBeGreaterThan(at + 2);
    server.loosen();

    const playedFrom = page.locator("video").evaluate(
      (film: HTMLVideoElement) =>
        new Promise<number>((resolve) => {
          film.addEventListener("playing", () => resolve(film.currentTime), { once: true });
        }),
    );

    await page.keyboard.press("Space");
    expect(Math.abs((await playedFrom) - to)).toBeLessThan(1);
    await expect.poll(() => place(page)).toBeGreaterThan(to + 1);
  } finally {
    await server.stop();
  }
});

test("opens no photo for an address that names none", async ({ page }) => {
  await openPhotos(page, home().bo, LIBRARY_FILES.length);
  await page.goto("/photos/?photo=123");
  await expect(photos(page)).toHaveCount(LIBRARY_FILES.length);
  await expect(viewer(page)).toHaveCount(0);

  await page.goto("/photos/?photo=nothing");
  await expect(said(page)).toHaveText("This photo is gone");
  await expect(viewer(page).getByRole("heading", { name: "This photo is gone" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(photos(page)).toHaveCount(LIBRARY_FILES.length);
});

test("says there are too many libraries to show together", async ({ page }) => {
  const { stack: running, server } = home();
  const person = await createPerson(running, "admin");
  const remove = await addEmptyLibraries(server, person, 17);

  try {
    await signIn(page, person);
    await page.goto("/photos/");
    await expect(
      page.getByRole("heading", { name: "There are too many photo libraries to show together" }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
    await expect(page.getByRole("main")).not.toContainText("name one");
  } finally {
    await remove();
  }
});

test("zooms in on a phone with two fingers or two taps, and tells a screen reader of each photo", async ({
  browser,
}) => {
  const { context, phone } = await openPhone(browser);
  const whileStill = await stillClock(phone);

  await openPhotos(phone, home().ada, ADAS.length);

  const at = ADAS.indexOf(TOLD_FILE);
  const older = await idOf(photos(phone).nth(at + 1));

  await photos(phone).nth(at).tap();
  await expect.poll(() => largeDrawn(phone)).toBe(true);

  const { href } = new URL(phone.url());
  const finger = await fingerOn(phone);

  await finger.pinch(
    [
      [180, 420],
      [230, 420],
    ],
    [
      [90, 420],
      [320, 420],
    ],
  );
  await expect.poll(async () => (await zoomOf(phone)).scale).toBeGreaterThan(2);

  // One finger then moves the photo, and turns to no other.
  const { x } = await zoomOf(phone);

  await finger.drag([300, 420], [200, 425]);
  await expect.poll(async () => (await zoomOf(phone)).x).toBeLessThan(x - 50);
  expect(phone.url()).toBe(href);

  await finger.pinch(
    [
      [90, 420],
      [320, 420],
    ],
    [
      [195, 420],
      [215, 420],
    ],
  );
  await expect.poll(() => zoomOf(phone)).toEqual({ scale: 1, x: 0, y: 0 });

  await whileStill(() => inTurn(2, () => phone.touchscreen.tap(300, 420)));
  await expect.poll(async () => (await zoomOf(phone)).scale).toBeCloseTo(2.5, 1);
  // On the right half, so what is there stays under the finger.
  expect((await zoomOf(phone)).x).toBeLessThan(0);
  await phone.waitForTimeout(400);
  await whileStill(() => inTurn(2, () => phone.touchscreen.tap(300, 420)));
  await expect.poll(async () => (await zoomOf(phone)).scale).toBe(1);

  await expect(said(phone)).toHaveText(/^Photo, .*July 3, 2024/u);

  const region = await said(phone).elementHandle();

  await viewer(phone).getByRole("button", { name: "Older photo" }).press("Enter");
  await expect(phone).toHaveURL(`/photos/?photo=${older}`);
  await expect(said(phone)).toHaveText(/^Photo, .*March 12, 2024/u);
  expect(await region.evaluate((element) => element.isConnected)).toBe(true);
  await context.close();
});
