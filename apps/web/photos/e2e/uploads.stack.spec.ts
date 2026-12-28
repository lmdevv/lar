import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { UPLOAD_CHUNK_BYTES, UPLOAD_OFFSET_HEADER } from "@lar-media/contracts/photo-uploads";
import { expect, test } from "@playwright/test";
import type { Locator, Page, Request, Route } from "@playwright/test";

import { failQuery } from "./failing-query";
import { photos } from "./harness";
import { openPhotoServer } from "./household";
import type { PhotoServer } from "./household";
import { buildMediaService } from "./media-service";
import { createPerson, ensureOwner, signIn, signInClient } from "./people";
import type { Person } from "./people";
import { drawPhoto, drawVideo, makeFolder, photoToolsAvailable } from "./photo-files";
import { openTile } from "./shared-device";
import { stackEnv } from "./stack-env";
import type { StackEnv } from "./stack-env";

const stack = stackEnv();

const hasTools = await photoToolsAvailable();

test.skip(stack === null, "needs the dev stack: scripts/dev-stack.sh up");

test.skip(!hasTools, "needs ffmpeg, exiftool, and heif-dec");

// The tests share one media server, which has the stack's one port for it.
test.describe.configure({ mode: "default" });

/** Where an upload starts, and where its bytes go. */
const START = "**/api/photos/uploads";

const PIECES = "**/api/photos/uploads/*";

interface Home {
  readonly stack: StackEnv;
  readonly server: PhotoServer;
  /** The generated files on this computer's disk. */
  readonly folder: string;
  readonly photo: string;
  /** A video of more than two chunks. */
  readonly video: string;
}

let opened: Home | null = null;

const home = (): Home => {
  if (opened === null) throw new Error("The server is not set up");

  return opened;
};

test.beforeAll(async () => {
  test.setTimeout(180_000);

  if (stack === null || !hasTools) return;

  await ensureOwner(stack);
  buildMediaService();

  const server = await openPhotoServer(stack);
  const folder = join(server.root, "computer");
  const photo = join(folder, "IMG_20240718_120000.jpg");
  const video = join(folder, "VID_20240716_120000.mp4");

  opened = { stack, server, folder, photo, video };
  await drawPhoto(photo, 0);
  await drawVideo(video, 8, 24);
  expect((await stat(video)).size).toBeGreaterThan(2 * UPLOAD_CHUNK_BYTES);
});

test.afterAll(() => opened?.server.stop());

const uploads = (page: Page): Locator => page.getByRole("region", { name: "Uploads" });

/** Has the browser's file picker pick files that are on the disk. */
const choose = async (page: Page, files: ReadonlyArray<string>): Promise<void> => {
  const choosing = page.waitForEvent("filechooser");

  await page.getByRole("button", { name: "Upload", exact: true }).first().click();
  await (await choosing).setFiles([...files]);
};

/** Signs a new person in, who has no photos, and opens Photos. */
const openEmpty = async (page: Page): Promise<Person> => {
  const person = await createPerson(home().stack, "member");

  await signIn(page, person);
  await page.goto("/photos/");
  await expect(page.getByRole("heading", { name: "No photos yet" })).toBeVisible();

  return person;
};

/** Holds the next such request until the test lets it go on. Later ones pass. */
const holdNext = async (
  page: Page,
  address: string,
  method: string,
): Promise<{ readonly held: Promise<Route> }> => {
  const { promise, resolve } = Promise.withResolvers<Route>();
  let isHolding = false;

  await page.route(address, async (route) => {
    if (isHolding || route.request().method() !== method) {
      await route.fallback();

      return;
    }

    isHolding = true;
    resolve(route);
  });

  return { held: promise };
};

const isPiece = (request: Request): boolean => request.method() === "PATCH";

/** Where each piece the page sends starts, and how many bytes it has. */
const piecesOf = (page: Page): ReadonlyArray<readonly [offset: number, bytes: number]> => {
  const pieces: Array<readonly [number, number]> = [];

  page.on("request", (request) => {
    if (!isPiece(request)) return;

    const { [UPLOAD_OFFSET_HEADER]: offset = "" } = request.headers();

    pieces.push([Number(offset), request.postDataBuffer()?.length ?? 0]);
  });

  return pieces;
};

const drawnPhotos = (page: Page): Promise<number> =>
  page
    .locator("[data-tile] img")
    .evaluateAll(
      (images) =>
        images.filter((image) => image instanceof HTMLImageElement && image.naturalWidth > 0)
          .length,
    );

test("uploads a photo and a video, and sends nothing of what the vault has", async ({ page }) => {
  const { folder, photo, video, stack: running } = home();
  const notes = join(folder, "notes.txt");
  const pieces = piecesOf(page);

  await writeFile(notes, "Not a photo");

  const person = await openEmpty(page);

  await choose(page, [photo, video, notes]);
  await expect(uploads(page)).toContainText("2 files uploaded");
  await expect(photos(page)).toHaveCount(2);

  const leftOut = uploads(page).getByRole("button", { name: "1 left out" });

  await expect(leftOut).toHaveAttribute("aria-expanded", "false");
  await leftOut.click();
  await expect(
    uploads(page).getByRole("region", { name: "Lar doesn't take files of this kind." }),
  ).toContainText("notes.txt");
  // The server reads both, and the page hears of each.
  await expect.poll(() => drawnPhotos(page)).toBeGreaterThanOrEqual(2);

  const sent = pieces.length;

  await choose(page, [photo]);
  await expect(uploads(page)).toContainText("1 already here");
  await expect(photos(page)).toHaveCount(2);

  const platform = await signInClient(running, person);

  try {
    const { page: rows } = await platform.photos.timeline.page({
      shelf: "timeline",
      paginationOpts: { numItems: 10, cursor: null },
    });

    const photoIds = rows.flatMap(({ id, kind }) => (kind === "image" ? [id] : []));

    await platform.photos.assets.trash({ photoIds });
  } finally {
    await platform.dispose();
  }

  await expect(photos(page)).toHaveCount(1);
  await choose(page, [photo]);
  await expect(uploads(page)).toContainText("1 back from the trash");
  await expect(photos(page)).toHaveCount(2);
  expect(pieces).toHaveLength(sent);

  await uploads(page).getByRole("button", { name: "Close" }).click();
  await expect(uploads(page)).toHaveCount(0);
});

/** The line over the photos that says how much room they take. */
const room = (page: Page): Locator =>
  page.getByRole("paragraph").filter({ hasText: /^Your photos take/u });

test("refuses a file past the person's limit, and takes it once the trash is empty", async ({
  page,
}) => {
  const { stack: running, photo, video } = home();
  const admin = await signInClient(running, await createPerson(running, "admin"));
  const person = await openEmpty(page);
  const device = await signInClient(running, person);
  const pieces = piecesOf(page);
  const [small, large] = await Promise.all([photo, video].map(async (path) => stat(path)));

  if (small === undefined || large === undefined) throw new Error("Both files are drawn");

  try {
    const { userId } = await device.core.auth.sessions.current();

    const setLimit = (bytes: number | null) =>
      admin.core.accounts.photoStorage.setLimit({ userId, bytes });

    await expect(room(page)).toHaveCount(0);

    // Room for either file, and not for both.
    await setLimit(large.size);
    await expect(room(page)).toContainText("0 B of");
    await expect(room(page)).not.toHaveClass(/text-danger/u);
    await choose(page, [photo]);
    await expect(uploads(page)).toContainText("1 file uploaded");
    await expect(room(page)).not.toContainText("0 B of");
    await uploads(page).getByRole("button", { name: "Close" }).click();

    const sent = pieces.length;

    // The one that is there already is no part of the trouble.
    await choose(page, [video, photo]);
    await expect(uploads(page)).toContainText("1 already here");

    const refused = uploads(page).getByRole("region", { name: /your photos may take\.$/u });

    await expect(refused).toContainText("This doesn't fit in the");
    await expect(refused.getByRole("listitem")).toHaveText(["VID_20240716_120000.mp4"]);
    expect(pieces).toHaveLength(sent);
    await expect(photos(page)).toHaveCount(1);

    const { page: rows } = await device.photos.timeline.page({
      shelf: "timeline",
      paginationOpts: { numItems: 10, cursor: null },
    });

    await device.photos.assets.trash({ photoIds: rows.map(({ id }) => id) });
    await expect(photos(page)).toHaveCount(0);
    await uploads(page).getByRole("button", { name: "Try again" }).click();
    await expect(
      uploads(page).getByRole("region", { name: /Empty your trash to make room\.$/u }),
    ).toBeVisible();

    const empty = page.getByRole("button", { name: "Empty trash" });

    await page.getByRole("link", { name: "Trash", exact: true }).click();
    // The timeline has the line too, and no such button.
    await expect(empty).toBeVisible();
    await expect(room(page)).toBeVisible();
    await empty.click();
    await page
      .getByRole("dialog", { name: "Empty the trash?" })
      .getByRole("button", { name: "Empty trash" })
      .click();
    await expect(page.getByRole("heading", { name: "The trash is empty" })).toBeVisible();
    await uploads(page).getByRole("button", { name: "Try again" }).click();
    await expect(uploads(page)).toContainText("1 file uploaded");

    await page.getByRole("link", { name: "Lar Photos" }).click();
    await expect(photos(page)).toHaveCount(1);
    expect(await device.photos.vault.storage({})).toEqual({
      usedBytes: large.size,
      limitBytes: large.size,
    });

    await expect(room(page)).toHaveClass(/text-danger/u);

    await setLimit(0);
    await choose(page, [photo]);

    const none = uploads(page).getByRole("region", {
      name: "You can't add photos: your limit is 0.",
    });

    await expect(none.getByRole("listitem")).toHaveText(["IMG_20240718_120000.jpg"]);
    await expect(room(page)).toContainText("of 0 B");
  } finally {
    await Promise.all([admin.dispose(), device.dispose()]);
  }
});

/** Where the first month's name and the first photo are, and how far down the name's text starts. */
const placesOf = async (page: Page) => {
  const month = page.getByRole("heading", { level: 2 }).first();

  return {
    month: await month.boundingBox(),
    photo: await photos(page).first().boundingBox(),
    text: await month.evaluate((heading) => {
      const range = document.createRange();

      range.selectNodeContents(heading);

      return range.getBoundingClientRect().top;
    }),
  };
};

test("says how much room is left over the timeline, which neither waits for it nor moves", async ({
  page,
}) => {
  const { stack: running, photo } = home();
  const admin = await signInClient(running, await createPerson(running, "admin"));
  const storage = await failQuery(page, "photos/vault:storage");
  const device = await signInClient(running, await openEmpty(page));

  try {
    const { userId } = await device.core.auth.sessions.current();

    const setLimit = (bytes: number | null) =>
      admin.core.accounts.photoStorage.setLimit({ userId, bytes });

    // Someone who has nothing and may add nothing has nothing to read there.
    await setLimit(50_000_000_000);
    await expect(room(page)).toContainText("0 B of 50 GB");
    await setLimit(0);
    await expect(room(page)).toHaveCount(0);
    await setLimit(null);

    await choose(page, [photo]);
    await expect(uploads(page)).toContainText("1 file uploaded");
    await expect(room(page)).toHaveCount(0);

    /** Opens the timeline before the limit is known, and has it come, at one size of the window. */
    const comesOver = async (width: number, height: number): Promise<void> => {
      storage.withhold();
      await page.setViewportSize({ width, height });
      await page.goto("/photos/");
      await expect(photos(page)).toHaveCount(1);
      await expect(room(page)).toHaveCount(0);

      const before = await placesOf(page);

      storage.end();
      await setLimit(50_000_000_000);
      await expect(room(page)).toContainText("of 50 GB");
      expect(await placesOf(page)).toEqual(before);

      const line = await room(page).boundingBox();

      expect((line?.y ?? 0) + (line?.height ?? Infinity)).toBeLessThanOrEqual(before.text);

      await setLimit(null);
      await expect(room(page)).toHaveCount(0);
      expect(await placesOf(page)).toEqual(before);
    };

    await comesOver(1280, 720);
    await comesOver(320, 640);

    const { page: rows } = await device.photos.timeline.page({
      shelf: "timeline",
      paginationOpts: { numItems: 10, cursor: null },
    });

    await device.photos.assets.trash({ photoIds: rows.map(({ id }) => id) });

    // In the trash it is for everyone, and there with the button beside it.
    const empty = page.getByRole("button", { name: "Empty trash" });

    storage.withhold();
    await page.goto("/photos/trash");
    await expect(page.getByRole("link", { name: "Trash", exact: true })).toBeVisible();
    await expect(empty).toHaveCount(0);
    storage.end();
    await page.reload();
    await expect(empty).toBeVisible();
    await expect(room(page)).toBeVisible();
    await expect(room(page)).not.toContainText(" of ");
  } finally {
    await Promise.all([admin.dispose(), device.dispose()]);
  }
});

/** Drags files and folders of this computer over the page, as the system does. */
const dragOver = async (page: Page, files: ReadonlyArray<string>) => {
  const browser = await page.context().newCDPSession(page);
  const data = { items: [], files: [...files], dragOperationsMask: 1 };
  const at = { x: 200, y: 300, data };

  await browser.send("Input.dispatchDragEvent", { type: "dragEnter", ...at });
  await browser.send("Input.dispatchDragEvent", { type: "dragOver", ...at });

  return {
    drop: () => browser.send("Input.dispatchDragEvent", { type: "drop", ...at }),
    /** The protocol has no way to leave the page, so the page is told as the browser tells it. */
    leave: () =>
      page.evaluate(({ x, y }) => {
        document
          .elementFromPoint(x, y)
          ?.dispatchEvent(new DragEvent("dragleave", { bubbles: true }));
      }, at),
  };
};

test("takes files and whole folders dropped anywhere, over an open photo too", async ({ page }) => {
  const { folder, photo } = home();
  const trip = join(folder, "Trip");
  const inside = join(trip, "Day 2", "IMG_20240710_120000.jpg");
  const empty = join(folder, "Empty");
  const area = page.locator('[data-slot="drop-area"]');

  await makeFolder(trip);
  await drawPhoto(join(trip, "IMG_20240711_120000.jpg"), 1);
  await drawPhoto(inside, 2);
  await writeFile(join(trip, "plan.txt"), "Not a photo");
  await mkdir(empty);
  await openEmpty(page);

  const first = await dragOver(page, [photo]);

  await expect(area).toBeVisible();
  await first.leave();
  await expect(area).toHaveCount(0);
  await first.drop();
  await expect(photos(page)).toHaveCount(1);

  // What the files are held over can go away under them, and then nothing says that they left.
  const second = await dragOver(page, [photo]);

  await expect(area).toBeVisible();
  await page.mouse.move(300, 300);
  await expect(area).toHaveCount(0);
  await second.drop();
  await expect(uploads(page)).toContainText("1 already here");
  await photos(page).first().click();
  await expect(page.getByRole("dialog", { name: "Open photo" })).toBeVisible();

  const over = await dragOver(page, [trip]);

  await expect(area).toBeVisible();
  await over.drop();
  await expect(area).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Open photo" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(photos(page)).toHaveCount(3);
  await expect(uploads(page)).toContainText("2 files uploaded");
  await expect(uploads(page).getByRole("button", { name: "1 left out" })).toBeVisible();

  // A picture dragged out of the page looks like a file from outside.
  await photos(page).first().dispatchEvent("dragstart");

  const own = await dragOver(page, [photo]);

  await drawn(page);
  await expect(area).toHaveCount(0);
  await own.leave();
  await photos(page).first().dispatchEvent("dragend");
  await uploads(page).getByRole("button", { name: "Close" }).click();

  const nothing = await dragOver(page, [empty]);

  await nothing.drop();
  await expect(uploads(page)).toContainText("Nothing to upload");
});

test("takes a dropped picture that is no file of a disk", async ({ page }) => {
  const picture = await readFile(home().photo, "base64");

  await openEmpty(page);
  await page.evaluate((bytes) => {
    const dataTransfer = new DataTransfer();

    const file = new File([Uint8Array.fromBase64(bytes)], "from-a-page.jpg", {
      type: "image/jpeg",
    });

    dataTransfer.items.add(file);

    for (const type of ["dragenter", "dragover", "drop"]) {
      document.body.dispatchEvent(
        new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }),
      );
    }
  }, picture);
  await expect(uploads(page)).toContainText("1 file uploaded");
  await expect(photos(page)).toHaveCount(1);
});

/** Drops a folder with one `picture`. The browser gives each read of it when the page hears "read". */
const dropSlowFolder = (page: Page, picture: string): Promise<void> =>
  page.evaluate((bytes) => {
    const file = new File([Uint8Array.fromBase64(bytes)], "slow.jpg", { type: "image/jpeg" });
    const reads = [[{ name: file.name, file: (give: (found: File) => void) => give(file) }], []];

    const folder = {
      name: "Slow",
      createReader: () => ({
        readEntries: (give: (found: (typeof reads)[number] | undefined) => void) => {
          addEventListener("read", () => give(reads.shift()), { once: true });
        },
      }),
    };

    const drop = new DragEvent("drop", { bubbles: true, cancelable: true });

    Object.defineProperty(drop, "dataTransfer", {
      value: { types: ["Files"], items: [{ webkitGetAsEntry: () => folder }] },
    });
    document.body.dispatchEvent(drop);
  }, picture);

test("shows that a dropped folder is read, and takes nothing of it after a stop", async ({
  page,
}) => {
  const { folder, photo } = home();
  const path = join(folder, "slow.jpg");
  const sent: Array<string> = [];

  await drawPhoto(path, 4);

  const picture = await readFile(path, "base64");

  page.on("request", (request) => {
    if (request.url().endsWith("/api/photos/uploads")) sent.push(request.postData() ?? "");
  });

  await openEmpty(page);
  await dropSlowFolder(page, picture);
  await expect(uploads(page)).toContainText("Looking for photos");
  await uploads(page).getByRole("button", { name: "Stop uploading" }).click();
  await expect(uploads(page)).toContainText("Stopped");
  await page.evaluate(() => dispatchEvent(new Event("read")));
  await choose(page, [photo]);
  await expect(uploads(page)).toContainText("1 file uploaded");
  expect(sent).toHaveLength(1);
  await expect(photos(page)).toHaveCount(1);

  const { held } = await holdNext(page, PIECES, "PATCH");

  await dropSlowFolder(page, picture);
  await expect(uploads(page)).toContainText("Looking for photos");
  await page.evaluate(() => dispatchEvent(new Event("read")));

  const piece = await held;

  await expect(uploads(page)).toContainText("0 of 1");
  await page.evaluate(() => dispatchEvent(new Event("read")));
  await piece.continue();
  await expect(uploads(page)).toContainText("1 file uploaded");
});

/** Two frames later the page has drawn whatever it draws of what happened. */
const drawn = (page: Page): Promise<void> =>
  page.evaluate(
    () =>
      new Promise<void>((done) => {
        requestAnimationFrame(() => requestAnimationFrame(() => done()));
      }),
  );

test("goes on where the server is when the line drops in the middle", async ({ page }) => {
  const { video } = home();
  const { size } = await stat(video);
  const pieces = piecesOf(page);
  let dropped = 0;

  await openEmpty(page);
  await page.route(PIECES, async (route) => {
    const at = route.request().headers()[UPLOAD_OFFSET_HEADER];

    if (at === String(UPLOAD_CHUNK_BYTES) && dropped === 0) {
      dropped += 1;
      await route.abort("connectionreset");
    } else await route.continue();
  });

  await choose(page, [video]);
  await expect(uploads(page)).toContainText("1 file uploaded");
  expect(dropped).toBe(1);

  const [first, second, ...rest] = Array.from(
    { length: Math.ceil(size / UPLOAD_CHUNK_BYTES) },
    (_, nth) => {
      const start = nth * UPLOAD_CHUNK_BYTES;

      return [start, Math.min(UPLOAD_CHUNK_BYTES, size - start)];
    },
  );

  // The second piece goes again after a question how far the server is, and the first does not.
  expect(pieces).toEqual([first, second, [0, 0], second, ...rest]);
});

/** Has the line back only for the page's own work: Vite's socket would then load the page anew. */
const withoutReload = (page: Page): Promise<void> =>
  page.routeWebSocket(
    (url) => !url.pathname.endsWith("/sync"),
    () => undefined,
  );

test("waits for the server with the first file it is given, once the page is ready", async ({
  page,
}) => {
  await withoutReload(page);

  const starting = page.waitForEvent("worker");

  await openEmpty(page);

  const worker = await starting;

  // Its code is all there once the same module can be had again.
  await worker.evaluate((url) => import(url), worker.url());
  await page.context().setOffline(true);
  await choose(page, [home().photo]);
  await expect(uploads(page)).toContainText("Reconnecting");
  await expect(page.getByRole("status").filter({ hasText: "Reconnecting" })).toHaveCount(1);
  await page.context().setOffline(false);
  await expect(uploads(page)).toContainText("1 file uploaded");
  await expect(photos(page)).toHaveCount(1);
});

test("goes on with a renewed token when the server refuses the one it has", async ({ page }) => {
  await openEmpty(page);

  let refused = 0;

  await page.route(START, async (route) => {
    refused += 1;

    if (refused > 1) await route.continue();
    else {
      await route.fulfill({
        status: 401,
        json: { code: "unauthenticated", message: "Not signed in" },
      });
    }
  });

  await choose(page, [home().photo]);
  await expect(uploads(page)).toContainText("1 file uploaded");
  expect(refused).toBe(2);
});

test("goes on while the server cannot say whose session it is", async ({ page }) => {
  const { video } = home();
  const identity = await failQuery(page, "core/auth/sessions:current");

  await openEmpty(page);

  const { held } = await holdNext(page, PIECES, "PATCH");

  await choose(page, [video]);

  const piece = await held;

  await identity.begin();

  const retry = page.getByRole("button", { name: "Try again" });

  await expect(retry).toBeVisible();
  await expect(uploads(page)).toContainText("0 of 1");
  identity.end();
  await piece.continue();
  await expect(uploads(page)).toContainText("1 file uploaded");
  await retry.click();
  await expect(photos(page)).toHaveCount(1);
});

test("stays on every screen, asks before the page closes, and gives up what is stopped", async ({
  page,
}) => {
  const { folder, photo, video } = home();

  const blank = join(folder, "blank.jpg");

  await writeFile(blank, "");
  await openEmpty(page);
  await choose(page, [photo]);
  await expect(photos(page)).toHaveCount(1);
  await expect(uploads(page)).toContainText("1 file uploaded");

  const { held } = await holdNext(page, PIECES, "PATCH");

  await choose(page, [video, blank]);
  await held;
  await expect(uploads(page)).toContainText("0 of 2");
  // What failed stands out only once nothing goes any more.
  await expect(uploads(page).getByRole("button", { name: "1 failed" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await photos(page).first().click();
  await page.keyboard.press("Escape");
  await expect(uploads(page)).toContainText("0 of 2");
  await page.getByRole("link", { name: "Favorites" }).click();
  await expect(page.getByRole("heading", { name: "No favorites yet" })).toBeVisible();
  await expect(uploads(page)).toContainText("0 of 2");

  const asking = page.waitForEvent("dialog");

  await page.close({ runBeforeUnload: true });

  const asked = await asking;

  expect(asked.type()).toBe("beforeunload");
  await asked.dismiss();

  const givenUp = page.waitForResponse((response) => response.request().method() === "DELETE");

  await uploads(page).getByRole("button", { name: "Stop uploading" }).click();
  await expect(uploads(page)).toContainText("1 stopped");
  await expect(uploads(page).getByRole("region", { name: "This file is empty." })).toBeVisible();
  expect(await (await givenUp).json()).toEqual({ kind: "cancelled" });

  // Nothing of it is left at the server, so it goes from the start.
  const pieces = piecesOf(page);

  await page.goto("/photos/");
  await choose(page, [video]);
  await expect(uploads(page)).toContainText("1 file uploaded");
  expect(pieces[0]).toEqual([0, UPLOAD_CHUNK_BYTES]);
  await expect(photos(page)).toHaveCount(2);
});

test("says that the disk is full, and tries again", async ({ page }) => {
  const { photo } = home();

  await openEmpty(page);

  // The server itself refuses a file larger than any disk.
  await page.route(START, async (route) => {
    await route.continue({
      postData: (route.request().postData() ?? "").replace(/"bytes":\d+/u, `"bytes":${2 ** 50}`),
    });
  });

  const refusing = page.waitForResponse((response) => response.url().endsWith("/uploads"));

  await choose(page, [photo]);
  expect((await refusing).status()).toBe(507);
  await expect(uploads(page)).toContainText("The server's disk has no room for this file");
  await expect(uploads(page)).toContainText("IMG_20240718_120000.jpg");
  await page.unroute(START);
  await uploads(page).getByRole("button", { name: "Try again" }).click();
  await expect(uploads(page)).toContainText("1 file uploaded");
  await expect(photos(page)).toHaveCount(1);
});

test("says that a file changed while it was sent, and gives it up", async ({ page }) => {
  const { folder } = home();
  const path = join(folder, "IMG_20240601_120000.jpg");

  await drawPhoto(path, 3);
  await openEmpty(page);

  const { held } = await holdNext(page, START, "POST");
  const givenUp = page.waitForResponse((response) => response.request().method() === "DELETE");

  await choose(page, [path]);

  const start = await held;

  await rm(path);
  await start.continue();
  await expect(uploads(page)).toContainText("This file changed or is gone. Pick it again.");
  await expect(uploads(page).getByRole("button", { name: "Try again" })).toHaveCount(0);
  expect((await givenUp).status()).toBe(200);
  await expect(photos(page)).toHaveCount(0);
});

test("makes one photo of a file that two tabs send at once", async ({ page }) => {
  const { video } = home();

  await openEmpty(page);

  const other = await page.context().newPage();

  await other.goto("/photos/");

  const both = [page, other];
  const holds = await Promise.all(both.map((each) => holdNext(each, PIECES, "PATCH")));

  await Promise.all(both.map((each) => choose(each, [video])));

  // Each has the same upload open, with its first piece on the way.
  const routes = await Promise.all(holds.map(({ held }) => held));

  await Promise.all(routes.map((route) => route.continue()));

  await Promise.all(
    both.map(async (each) => {
      await expect(uploads(each)).toContainText(/1 file uploaded|1 already here/u);
      await expect(photos(each)).toHaveCount(1);
    }),
  );
});

test("goes to sign in without asking when the session ends", async ({ page }) => {
  const { video, stack: running } = home();
  const person = await openEmpty(page);
  const { held } = await holdNext(page, PIECES, "PATCH");
  const asked: Array<string> = [];

  page.on("dialog", async (dialog) => {
    asked.push(dialog.type());
    await dialog.accept();
  });

  await choose(page, [video]);
  await held;

  const platform = await signInClient(running, person);

  try {
    await platform.core.auth.sessions.endAll({ keepCurrent: true });
  } finally {
    await platform.dispose();
  }

  await expect(page.getByLabel("Username")).toBeVisible();
  expect(asked).toEqual([]);
});

test("offers no upload to a session that may not", async ({ page }) => {
  const { photo } = home();
  const person = await createPerson(home().stack, "member");
  const sent: Array<string> = [];

  page.on("request", (request) => {
    if (request.url().includes("/api/photos/uploads")) sent.push(request.method());
  });

  // The core says of this session that it holds no `photos:edit`.
  await page.routeWebSocket("**/sync", (route) => {
    const core = route.connectToServer();

    core.onMessage((message) =>
      route.send(message.toString().replaceAll(/"photos:edit",|,"photos:edit"/gu, "")),
    );
  });

  await signIn(page, person);
  await page.goto("/photos/");
  await expect(page.getByRole("heading", { name: "No photos yet" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Upload" })).toHaveCount(0);

  const { leave } = await dragOver(page, [photo]);

  await drawn(page);
  await expect(page.locator('[data-slot="drop-area"]')).toHaveCount(0);
  await leave();
  expect(sent).toEqual([]);
});

test("offers no upload on a person's tile on a shared device", async ({ page }) => {
  const { stack: running } = home();
  const unlist = await openTile(page, running, await createPerson(running, "member"));

  try {
    await page.goto("/photos/");
    await expect(page.getByText("Photos stay private here")).toBeVisible();
    await expect(page.getByRole("button", { name: "Upload" })).toHaveCount(0);
  } finally {
    await unlist();
  }
});

/** Whether no words, buttons, or links of the status run out of it, or into each other. */
const isTidy = (page: Page): Promise<boolean> =>
  uploads(page).evaluate((status) => {
    const card = status.getBoundingClientRect();

    const boxes = [...status.querySelectorAll("span.tabular-nums, button, a")].flatMap(
      (element) => {
        const range = document.createRange();

        // Words can run out of the box of their element, which a range shows.
        range.selectNodeContents(element);

        const box = (element.matches("button, a") ? element : range).getBoundingClientRect();

        return box.width === 0 ? [] : [box];
      },
    );

    return boxes.every(
      ({ left, right, top, bottom }, nth) =>
        left >= card.left &&
        right <= card.right &&
        top >= card.top &&
        bottom <= card.bottom &&
        boxes
          .slice(nth + 1)
          .every(
            (other) =>
              right <= other.left ||
              other.right <= left ||
              bottom <= other.top ||
              other.bottom <= top,
          ),
    );
  });

/** Whether everything to press in the top bar is in the window, and nothing there lies over another. */
const barFits = (page: Page): Promise<boolean> =>
  page.getByRole("banner").evaluate((bar) => {
    const boxes = [...bar.querySelectorAll("a, button")].flatMap((each) => {
      const box = each.getBoundingClientRect();

      return box.width === 0 ? [] : [box];
    });

    return boxes.every(
      ({ left, right }, nth) =>
        left >= 0 && right <= (boxes[nth + 1]?.left ?? document.documentElement.clientWidth),
    );
  });

test("fits a phone of 320 pixels, with what failed and why", async ({ page }) => {
  const { photo, video, folder } = home();
  const [blank, notes] = [join(folder, "blank.jpg"), join(folder, "notes.txt")];
  let status = 502;

  await Promise.all([writeFile(blank, ""), writeFile(notes, "x")]);
  await page.setViewportSize({ width: 320, height: 568 });
  await openEmpty(page);

  await page.route(START, (route) =>
    route.fulfill({
      status,
      json: { code: "rate_limited", message: "The server's disk has no room for this file" },
    }),
  );

  await choose(page, [photo, blank, notes]);
  await expect(uploads(page)).toContainText("Reconnecting");
  await expect(uploads(page).getByRole("button", { name: "1 failed · 1 left out" })).toBeVisible();
  expect(await isTidy(page)).toBe(true);
  await uploads(page).getByRole("button", { name: "Stop uploading" }).click();
  await expect(uploads(page)).toContainText("1 stopped");
  expect(await isTidy(page)).toBe(true);
  await uploads(page).getByRole("button", { name: "Close" }).click();

  status = 507;
  await choose(page, [photo, video]);
  await expect(uploads(page).getByRole("button", { name: "2 failed" })).toBeVisible();

  const inside = await page.evaluate(() =>
    [...document.querySelectorAll("header button, header a, section button, section li")].every(
      (element) => {
        const { left, right } = element.getBoundingClientRect();

        return left >= 0 && right <= window.innerWidth;
      },
    ),
  );

  expect(inside).toBe(true);
  expect(await isTidy(page)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
});

test("says over an album that files go to the timeline, on a phone too", async ({ page }) => {
  const { photo, folder } = home();
  const [other, blank] = [join(folder, "IMG_20240705_120000.jpg"), join(folder, "blank.jpg")];

  await Promise.all([drawPhoto(other, 3), writeFile(blank, "")]);

  const person = await openEmpty(page);
  const device = await signInClient(home().stack, person);
  const area = page.locator('[data-slot="drop-area"]');
  const there = uploads(page).getByRole("link", { name: "To your timeline" });
  const upload = page.getByRole("banner").getByRole("button", { name: "Upload" });

  try {
    const { albumId } = await device.photos.albums.create({ name: "Trip" });

    // On the timeline there is nothing to say of it.
    const over = await dragOver(page, [photo]);

    await expect(area).toBeVisible();
    await expect(area).toHaveText("");
    await over.drop();
    await expect(uploads(page)).toContainText("1 file uploaded");
    await expect(there).toHaveCount(0);

    await page.goto(`/photos/albums/${albumId}`);
    await expect(page.getByRole("heading", { name: "No photos in it yet" })).toBeVisible();
    await expect(upload).toBeVisible();
    await page.setViewportSize({ width: 320, height: 568 });
    await expect(upload).toBeHidden();
    expect(await barFits(page)).toBe(true);

    const above = await dragOver(page, [other, blank]);

    await expect(area).toHaveText("To your timeline");
    await above.drop();
    await expect(uploads(page)).toContainText("1 file uploaded");
    await expect(uploads(page).getByRole("button", { name: "1 failed" })).toBeVisible();
    expect(await isTidy(page)).toBe(true);
    await expect(page.getByRole("heading", { name: "No photos in it yet" })).toBeVisible();

    // The status covers neither what the album offers nor its owner's buttons.
    await page.getByRole("link", { name: "Pick photos" }).click({ trial: true });
    await page.getByRole("button", { name: "Share" }).click({ trial: true });
    await there.click();
    await expect(photos(page)).toHaveCount(2);
    await expect(there).toHaveCount(0);
    await expect(upload).toBeVisible();
    expect(await barFits(page)).toBe(true);
  } finally {
    await device.dispose();
  }
});

test("keeps a message with Undo off the way to stop, on a phone", async ({ page }) => {
  const { photo, folder } = home();
  const blank = join(folder, "blank.jpg");
  const others = Array.from({ length: 12 }, (_, nth) => join(folder, `notes ${nth}.txt`));

  await Promise.all([blank, ...others].map((path) => writeFile(path, "")));
  await page.setViewportSize({ width: 320, height: 568 });
  await openEmpty(page);
  await choose(page, [photo, blank, ...others]);
  await expect(uploads(page)).toContainText("1 file uploaded");

  const list = uploads(page).getByRole("button", { name: "1 failed · 12 left out" });

  // Open, the list lies over the photo on so small a screen.
  await list.click();
  await photos(page).first().click();
  await page.getByRole("button", { name: "Move to trash" }).click();

  const undo = page.getByRole("button", { name: "Undo" });

  await expect(undo).toBeVisible();
  // A message stays for as long as the pointer is on it.
  await undo.hover();
  await list.press("Enter");
  await expect(uploads(page).getByText("notes 11.txt")).toBeAttached();
  await expect
    .poll(async () => {
      const [over, under] = await Promise.all([
        page.locator("[data-sonner-toast]").boundingBox(),
        uploads(page).boundingBox(),
      ]);

      return over !== null && under !== null && over.y >= 0 && over.y + over.height <= under.y;
    })
    .toBe(true);
  await uploads(page).getByRole("button", { name: "Close" }).click();
  await expect(uploads(page)).toHaveCount(0);
  await expect(undo).toBeVisible();
});
