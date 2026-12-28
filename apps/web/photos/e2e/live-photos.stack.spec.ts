import { readFile } from "node:fs/promises";

import { devices, expect, test } from "@playwright/test";
import type { Browser, Download, Locator, Page, Route } from "@playwright/test";

import { fingerOn } from "./finger";
import { inTurn, photos } from "./harness";
import { addLivePhoto, fillVault, openPhotoServer } from "./household";
import type { PhotoServer } from "./household";
import { buildMediaService } from "./media-service";
import { createPerson, ensureOwner, signIn, signInClient } from "./people";
import type { Person } from "./people";
import { drawUndrawnVideo, photoToolsAvailable } from "./photo-files";
import { isOpen, largeDrawn, openPhotos, said, viewer } from "./photo-screens";
import { quickClock } from "./quick-clock";
import { stackEnv } from "./stack-env";

const stack = stackEnv();

const hasTools = await photoToolsAvailable();

test.skip(stack === null, "needs the dev stack: scripts/dev-stack.sh up");

test.skip(!hasTools, "needs ffmpeg, exiftool, and heif-dec");

// The tests share one media server, which has the stack's one port for it.
test.describe.configure({ mode: "default" });

/** Photos of the vault, newest first; the second and the third are Live Photos. */
const PLAIN = ["IMG_20240718_120000.jpg", "IMG_20240312_120000.jpg"];

/** Whose clip is still going whenever a test looks at it. */
const LONG = "IMG_20240710_120000";

/** Whose clip ends soon. */
const SHORT = "IMG_20240705_120000";

const PHOTOS = 4;

interface Vault {
  readonly server: PhotoServer;
  readonly eve: Person;
  readonly originals: { readonly still: string; readonly clip: string };
}

let vault: Vault | null = null;

let server: PhotoServer | null = null;

const eves = (): Vault => {
  if (vault === null) throw new Error("Eve's vault is not set up");

  return vault;
};

test.beforeAll(async () => {
  test.setTimeout(180_000);

  if (stack === null || !hasTools) return;

  await ensureOwner(stack);
  buildMediaService();
  server = await openPhotoServer(stack);

  const eve = await createPerson(stack, "member");

  await fillVault(server, eve, PLAIN);
  await addLivePhoto(server, eve, SHORT, { index: 3, seconds: 2 });

  const originals = await addLivePhoto(server, eve, LONG, { index: 1, seconds: 60 });

  vault = { server, eve, originals };
});

test.afterAll(async () => server?.stop());

const button = (page: Page, name: string): Locator =>
  viewer(page).getByRole("button", { name, exact: true });

const clip = (page: Page): Locator => viewer(page).locator("video");

/**
 * Waits until the clip shows moving pictures, with its sound. By then so much of it has played that
 * the next press is no second half of a double click.
 */
const plays = async (page: Page): Promise<void> => {
  await expect
    .poll(() => clip(page).evaluate((film: HTMLVideoElement) => film.currentTime))
    .toBeGreaterThan(0.6);
  await expect(clip(page)).toHaveCSS("opacity", "1");
  expect(
    await clip(page).evaluate((film: HTMLVideoElement) => [film.muted, film.loop, film.controls]),
  ).toEqual([false, false, false]);
};

/** Holds that the photo is a still again, whose clip can be played. */
const isStill = async (page: Page): Promise<void> => {
  await expect(clip(page)).toHaveCount(0);
  await expect(button(page, "Play Live Photo")).toBeVisible();
  await expect.poll(() => largeDrawn(page)).toBe(true);
};

/** Waits until the next press can be no second half of a double click with the last. */
const pressesAnew = (page: Page): Promise<void> => page.waitForTimeout(600);

const openLong = async (page: Page): Promise<void> => {
  await openPhotos(page, eves().eve, PHOTOS);
  await photos(page).nth(1).click();
  await isStill(page);
};

const openPhone = async (browser: Browser) => {
  const context = await browser.newContext(devices["Pixel 7"]);

  return { context, phone: await context.newPage() };
};

test("shows a Live Photo once in the grid, with a mark and no length", async ({ page }) => {
  await openPhotos(page, eves().eve, PHOTOS);

  const names = await photos(page).evaluateAll((tiles) =>
    tiles.map((tile) => tile.getAttribute("aria-label") ?? ""),
  );

  expect(names.map((name) => name.split(",")[0])).toEqual([
    "Photo",
    "Live Photo",
    "Live Photo",
    "Photo",
  ]);
  await expect(photos(page)).toHaveText(["", "", "", ""]);
  await expect(photos(page).nth(0).locator("svg")).toHaveCount(0);
  await expect(photos(page).nth(1).locator("svg")).toHaveCount(1);
});

test("plays a Live Photo once when asked, and by itself never", async ({ page }) => {
  // Someone who wants less motion asks for this one.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() => {
    for (const kind of ["playing", "pause"]) {
      document.addEventListener(
        kind,
        ({ target }) => {
          if (!(target instanceof HTMLVideoElement)) return;

          const { dataset } = document.documentElement;
          const heard = kind === "playing" ? "begun" : target.ended ? "ended" : "stopped";

          dataset[heard] = `${dataset[heard] ?? ""}|`;
        },
        true,
      );
    }
  });
  await openPhotos(page, eves().eve, PHOTOS);
  await photos(page).nth(2).click();
  await isStill(page);
  await expect(said(page)).toHaveText(/^Live Photo, .*July 5, 2024/u);

  const html = page.locator("html");

  await expect(html).not.toHaveAttribute("data-begun");
  await button(page, "Play Live Photo").click();
  await expect(html).toHaveAttribute("data-ended", "|");
  await isStill(page);
  await expect(html).toHaveAttribute("data-begun", "|");

  // And once more for the next press, with the keyboard.
  await button(page, "Play Live Photo").press("Enter");
  await expect(html).toHaveAttribute("data-ended", "||");
  await isStill(page);
});

test("goes back to the still when it is stopped, zoomed into, turned, or closed", async ({
  page,
}) => {
  await openLong(page);

  const url = page.url();

  const play = async (): Promise<void> => {
    await button(page, "Play Live Photo").click();
    await plays(page);
  };

  await play();

  // As large as the still, and where it is.
  const [film, still] = await Promise.all([
    clip(page).boundingBox(),
    viewer(page).locator('[aria-hidden="false"] > [data-slot="photo"]').boundingBox(),
  ]);

  expect(film?.width).toBeCloseTo(still?.width ?? 0, 0);
  expect(film?.height).toBeCloseTo(still?.height ?? 0, 0);
  expect(film?.x).toBeCloseTo(still?.x ?? 0, 0);
  expect(film?.y).toBeCloseTo(still?.y ?? 0, 0);

  await button(page, "Stop").click();
  await isStill(page);
  await pressesAnew(page);

  await play();
  await page.keyboard.press("+");
  await expect(clip(page)).toHaveCount(0);
  // Zoomed into, a photo is looked at closely.
  await expect(button(page, "Play Live Photo")).toHaveCount(0);
  await page.keyboard.press("-");
  await isStill(page);

  await play();
  await page.keyboard.press("ArrowRight");
  await expect(clip(page)).toHaveCount(0);
  await expect(page).not.toHaveURL(url);
  await page.keyboard.press("ArrowLeft");
  await expect(page).toHaveURL(url);
  // Come back to, it waits to be asked.
  await isStill(page);

  await play();
  await page.keyboard.press("Escape");
  await expect(viewer(page)).toHaveCount(0);
  await expect(page.locator("video")).toHaveCount(0);
});

test("starts a clip once for a double click", async ({ page }) => {
  await openLong(page);
  await button(page, "Play Live Photo").dblclick();
  await plays(page);
  await expect(button(page, "Stop")).toBeVisible();
  // The clicks were the button's, and zoomed nothing.
  await expect(clip(page)).toHaveCount(1);
});

test("offers no clip on a photo that has none", async ({ page }) => {
  await openPhotos(page, eves().eve, PHOTOS);
  await photos(page).first().click();
  await expect.poll(() => largeDrawn(page)).toBe(true);
  await button(page, "More").click();
  await expect(page.getByRole("menuitem")).toHaveText(["Add to album"]);
  await expect(button(page, "Play Live Photo")).toHaveCount(0);
});

const loading = (page: Page): Locator => viewer(page).getByRole("status", { name: "Loading" });

/** Answers each request for the clip a page plays by `answer`, told how many there were before it. */
const clipAnswers = async (
  page: Page,
  answer: (route: Route, before: number) => Promise<void>,
): Promise<void> => {
  let asked = 0;

  await page.route("**/photos/image/*/*/play/**", (route) => {
    // The page asks for the file's status, too, to know why it failed.
    if (route.request().method() === "HEAD") return answer(route, asked - 1);

    asked += 1;

    return answer(route, asked - 1);
  });
};

test("tries a clip again whose file fails, with a sign that it loads, and plays it", async ({
  page,
}) => {
  const failures = [503, 404];

  await clipAnswers(page, (route, before) => {
    const status = failures[before];

    return status === undefined ? route.continue() : route.fulfill({ status, body: "" });
  });
  await openLong(page);
  await button(page, "Play Live Photo").click();
  await expect(loading(page)).toHaveCSS("opacity", "1");
  await expect(button(page, "Stop")).toBeVisible();
  await expect.poll(() => largeDrawn(page)).toBe(true);
  await plays(page);
  await expect(loading(page)).toHaveCount(0);
  await expect(page.getByText("This clip can't play here")).toHaveCount(0);
});

test("says so at the end of its tries when a clip's file is no film", async ({ page }) => {
  let tries = 0;

  await clipAnswers(page, (route, before) => {
    tries = Math.max(tries, before + 1);

    return route.fulfill({ contentType: "video/mp4", body: "no film ".repeat(400) });
  });
  await openLong(page);
  await button(page, "Play Live Photo").click();
  await expect(page.getByText("This clip can't play here")).toHaveCount(1, { timeout: 20_000 });
  expect(tries).toBe(3);
  await isStill(page);
});

test("gives up on a clip that the server never answers for", async ({ page }) => {
  let tries = 0;

  const clock = await quickClock(page, (address) => address.includes("/play/"));

  // Without an answer, as from a server that hangs.
  await clipAnswers(page, (_, before) => {
    tries = before + 1;

    return Promise.resolve();
  });
  await openLong(page);
  await button(page, "Play Live Photo").click();
  await expect.poll(() => tries).toBe(1);
  await clock.pass(20);
  await expect(loading(page)).toHaveCount(1);
  expect(tries).toBe(1);
  await clock.passUntil(() => tries === 2);
  await clock.passUntil(async () => (await clip(page).count()) === 0);
  await expect(page.getByText("This clip can't play here")).toHaveCount(1);
  expect(tries).toBe(4);
  await isStill(page);
});

test("stays a still where the browser refuses to play", async ({ page }) => {
  await page.addInitScript(() => {
    let refused = 0;

    HTMLMediaElement.prototype.play = () => {
      refused += 1;
      document.documentElement.dataset.refused = String(refused);

      return Promise.reject(new DOMException("Not without a press", "NotAllowedError"));
    };
  });
  await openLong(page);
  await button(page, "Play Live Photo").click();
  await expect(page.locator("html")).toHaveAttribute("data-refused", /./u);
  await isStill(page);
  await expect(page.getByText("This clip can't play here")).toHaveCount(0);
});

test("draws its button on dark over a bright photo, also under the mouse", async ({ page }) => {
  await openLong(page);

  const play = button(page, "Play Live Photo");

  /** How bright the button's ground is over white, from 0 to 1. */
  const brightness = () =>
    play.evaluate((element) => {
      const pen = document.createElement("canvas").getContext("2d");

      if (pen === null) throw new Error("The page draws nothing");

      pen.fillStyle = "white";
      pen.fillRect(0, 0, 1, 1);
      pen.fillStyle = getComputedStyle(element).backgroundColor;
      pen.fillRect(0, 0, 1, 1);

      return Math.max(...pen.getImageData(0, 0, 1, 1).data.slice(0, 3)) / 255;
    });

  const [resting] = [await brightness(), await play.hover()];

  expect(resting).toBeLessThan(0.6);
  await expect.poll(brightness).toBeLessThan(resting);
});

test("says once that a clip can't play, and keeps the photo", async ({ page }) => {
  const undrawn = `${eves().server.root}/../undrawn-clip.mp4`;

  await drawUndrawnVideo(undrawn);
  await page.route("**/photos/image/*/*/play/**", (route) =>
    route.fulfill({ path: undrawn, contentType: "video/mp4" }),
  );
  await openLong(page);
  await button(page, "Play Live Photo").click();
  await expect(page.getByText("This clip can't play here")).toHaveCount(1);
  await isStill(page);
});

test("saves the photo, and its clip from More", async ({ page }) => {
  await openLong(page);

  const saved = async (press: () => Promise<void>) => {
    const download: Promise<Download> = page.waitForEvent("download");

    await press();

    const file = await download;

    expect(await file.failure()).toBeNull();

    return { name: file.suggestedFilename(), bytes: await readFile(await file.path()) };
  };

  const { still, clip: film } = eves().originals;
  const photo = await saved(() => viewer(page).getByRole("link", { name: "Download" }).click());

  expect(photo.name).toBe(`${LONG}.JPG`);
  expect(photo.bytes.equals(await readFile(still))).toBe(true);
  await button(page, "More").click();

  const itsClip = await saved(() => page.getByRole("menuitem", { name: "Download clip" }).click());

  expect(itsClip.name).toBe(`${LONG}.MOV`);
  expect(itsClip.bytes.equals(await readFile(film))).toBe(true);
  await page.keyboard.press("i");
  await expect(page.getByRole("complementary", { name: "Details" })).toContainText(`${LONG}.MOV`);
});

test("goes to the trash and back as one photo", async ({ page }) => {
  await openLong(page);
  await button(page, "Move to trash").click();
  await page.keyboard.press("Escape");
  await expect(photos(page)).toHaveCount(PHOTOS - 1);
  await page.getByRole("link", { name: "Trash" }).click();
  await expect(photos(page)).toHaveCount(1);
  await expect(photos(page).first()).toHaveAccessibleName(/^Live Photo, .* 29 days left$/u);
  await page.getByRole("button", { name: "Empty trash" }).click();

  const question = page.getByRole("dialog", { name: "Empty the trash?" });

  await expect(question).toContainText("1 photo");
  await expect(question).not.toContainText("2");
  await page.keyboard.press("Escape");
  await photos(page).first().click();
  // It plays there too, under no message of what was done, and its clip can still be saved.
  await expect(page.getByRole("button", { name: "Undo" })).toBeVisible();
  await button(page, "Play Live Photo").click({ timeout: 3000 });
  await plays(page);
  await button(page, "More").click();
  await expect(page.getByRole("menuitem")).toHaveText(["Download clip"]);
  await page.keyboard.press("Escape");
  await button(page, "Restore").click();
  await expect(photos(page)).toHaveCount(0);
  await page.goto("/photos/");
  await expect(photos(page)).toHaveCount(PHOTOS);
  await expect(photos(page).nth(1)).toHaveAccessibleName(/^Live Photo/u);
});

test("plays for someone an album lends it to, who can save neither file", async ({ page }) => {
  const {
    eve,
    server: { stack: running },
  } = eves();

  const fay = await createPerson(running, "member");
  const [owner, guest] = [await signInClient(running, eve), await signInClient(running, fay)];

  try {
    const { page: rows } = await owner.photos.timeline.page({
      shelf: "timeline",
      paginationOpts: { numItems: 10, cursor: null },
    });

    const { albumId } = await owner.photos.albums.create({ name: "Lent" });
    const { userId } = await guest.core.auth.sessions.current();

    await owner.photos.albums.addPhotos({ albumId, photoIds: rows.map(({ id }) => id) });
    await owner.photos.albums.share({ albumId, principal: { kind: "user", userId } });
    await signIn(page, fay);
    await page.goto(`/photos/albums/${albumId}`);
    await expect(photos(page)).toHaveCount(PHOTOS);

    const long = photos(page).nth(2);

    await expect(long).toHaveAccessibleName(/^Live Photo/u);
    await long.click();
    await isStill(page);
    await button(page, "Play Live Photo").click();
    await plays(page);
    await expect(viewer(page).getByRole("link", { name: "Download" })).toHaveCount(0);
    await expect(button(page, "More")).toHaveCount(0);

    // Taken out of the album, the clip closes with the photo.
    await owner.photos.albums.remove({ albumId });
    await expect(clip(page)).toHaveCount(0);
  } finally {
    await Promise.all([owner.dispose(), guest.dispose()]);
  }
});

test("plays on the narrowest phone, until it is pulled, swiped away, or zoomed into", async ({
  browser,
}) => {
  const { context, phone } = await openPhone(browser);

  await phone.setViewportSize({ width: 320, height: 640 });
  await openPhotos(phone, eves().eve, PHOTOS);

  const older = (await photos(phone).nth(2).getAttribute("data-tile")) ?? "";

  await photos(phone).nth(1).tap();
  await isStill(phone);

  const play = button(phone, "Play Live Photo");

  // It is wholly on the screen, large enough for a finger, and covers no other button.
  // It grows with the viewer as that opens.
  await expect.poll(async () => (await play.boundingBox())?.width).toBe(44);

  const box = await play.boundingBox();

  if (box === null) throw new Error("The button is not drawn");

  expect(box.height).toBe(44);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(640);

  const others = await viewer(phone).locator("button:visible, a:visible").all();

  await inTurn(others.length, async (number) => {
    const other = others[number - 1];

    if (other === undefined || (await other.getAttribute("aria-label")) === "Play Live Photo") {
      return;
    }

    const there = await other.boundingBox();

    if (there === null) return;

    const isApart =
      there.x >= box.x + box.width ||
      there.x + there.width <= box.x ||
      there.y >= box.y + box.height ||
      there.y + there.height <= box.y;

    // The sides of the photo turn it, and are under everything.
    expect(isApart || there.height > 300).toBe(true);
  });

  await play.tap();
  await plays(phone);

  const finger = await fingerOn(phone);

  await finger.pinch(
    [
      [140, 320],
      [180, 320],
    ],
    [
      [60, 320],
      [260, 320],
    ],
  );
  await expect(clip(phone)).toHaveCount(0);
  await finger.pinch(
    [
      [60, 320],
      [260, 320],
    ],
    [
      [150, 320],
      [170, 320],
    ],
  );
  await isStill(phone);
  await pressesAnew(phone);
  await play.tap();
  await plays(phone);
  // Pulled only a little and let go of, the photo goes back to its place, as a still.
  await finger.down(280, 320);
  await finger.move(260, 321);
  await finger.move(230, 322);
  await expect(clip(phone)).toHaveCount(0);
  await finger.move(270, 322);
  await finger.up();
  await isStill(phone);
  await pressesAnew(phone);
  await play.tap();
  await plays(phone);
  await finger.drag([280, 320], [40, 325], { restMs: 100 });
  await expect(clip(phone)).toHaveCount(0);
  await isOpen(phone, older);
  await context.close();
});
