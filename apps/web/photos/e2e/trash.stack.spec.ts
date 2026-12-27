import type { PlatformSdk } from "@lar-media/sdk/promise";
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

import { photos } from "./harness";
import { holdSocket } from "./held-socket";
import { fillVault, openPhotoServer } from "./household";
import type { PhotoServer } from "./household";
import { buildMediaService } from "./media-service";
import { createPerson, ensureOwner, signIn, signInClient } from "./people";
import type { Person } from "./people";
import { photoToolsAvailable } from "./photo-files";
import { allDrawn, viewer } from "./photo-screens";
import { quickClock } from "./quick-clock";
import { stackEnv } from "./stack-env";

const stack = stackEnv();

const hasTools = await photoToolsAvailable();

test.skip(stack === null, "needs the dev stack: scripts/dev-stack.sh up");

test.skip(!hasTools, "needs ffmpeg, exiftool, and heif-dec");

// The tests share one media server, which has the stack's one port for it.
test.describe.configure({ mode: "default" });

const FILES = ["IMG_20240718_120000.jpg", "IMG_20240610_120000.jpg", "IMG_20240504_120000.jpg"];

type Shelf = "archive" | "timeline" | "trash";

interface Dee {
  readonly person: Person;
  /** Dee on another device. */
  readonly device: PlatformSdk;
}

let server: PhotoServer | null = null;

let someone: Dee | null = null;

const dee = (): Dee => {
  if (someone === null) throw new Error("Dee is not set up");

  return someone;
};

/** The ids of what Dee has on a shelf, newest first, as their other device reads them. */
const namesOn = async (shelf: Shelf) => {
  const { page } = await dee().device.photos.timeline.page({
    shelf,
    paginationOpts: { numItems: 200, cursor: null },
  });

  return page.map(({ id }) => id);
};

test.beforeAll(async () => {
  test.setTimeout(180_000);

  if (stack === null || !hasTools) return;

  await ensureOwner(stack);
  buildMediaService();
  server = await openPhotoServer(stack);
});

test.afterAll(async () => server?.stop());

test.beforeEach(async () => {
  if (server === null) throw new Error("The media server is not up");

  const person = await createPerson(server.stack, "member");

  await fillVault(server, person, FILES);
  someone = { person, device: await signInClient(server.stack, person) };
});

test.afterEach(async () => {
  await someone?.device.dispose();
  someone = null;
});

const button = (on: Locator | Page, name: string): Locator =>
  on.getByRole("button", { name, exact: true });

const question = (page: Page): Locator => page.getByRole("dialog", { name: "Empty the trash?" });

test("says of each photo in the trash when it goes, and of no other", async ({ page }) => {
  const { person, device } = dee();
  const [newest] = await namesOn("timeline");

  if (newest === undefined) throw new Error("Dee has photos");

  await device.photos.assets.trash({ photoIds: [newest] });
  await signIn(page, person);
  await page.goto("/photos/");
  await expect(photos(page)).toHaveCount(FILES.length - 1);
  await expect(photos(page).first()).not.toHaveAccessibleName(/left/u);
  await expect(button(page, "Empty trash")).toHaveCount(0);

  // The server keeps it 30 days, of which 29 are whole from the moment after.
  await page.getByRole("link", { name: "Trash" }).click();
  await expect(photos(page)).toHaveCount(1);
  await expect(photos(page).first()).toHaveText("29 days");
  await expect(photos(page).first()).toHaveAccessibleName(/, 29 days left$/u);
  await photos(page).first().click();
  await page.keyboard.press("i");
  await expect(page.getByRole("complementary", { name: "Details" })).toContainText("29 days left");
  // It is on its way out, and goes into no album.
  await expect(button(viewer(page), "Restore")).toBeVisible();
  await expect(button(viewer(page), "More")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(viewer(page)).toHaveCount(0);

  // One that gets there while the page is open is counted by the time it does.
  await device.photos.assets.trash({ photoIds: await namesOn("timeline") });
  await expect(photos(page)).toHaveText(FILES.map(() => "29 days"));
});

test("counts the days again on a page that stays open", async ({ page }) => {
  const { person, device } = dee();
  const clock = await quickClock(page);

  await device.photos.assets.trash({ photoIds: await namesOn("timeline") });
  await signIn(page, person);
  await page.goto("/photos/trash");
  await expect(photos(page)).toHaveText(FILES.map(() => "29 days"));
  await page.clock.setSystemTime(Date.now() + 86_400_000);
  await clock.pass(60);
  await expect(photos(page)).toHaveText(FILES.map(() => "28 days"));
});

test("asks before it empties the trash, and empties it only then", async ({ page }) => {
  const { person, device } = dee();
  const [kept, ...trashed] = await namesOn("timeline");

  if (kept === undefined) throw new Error("Dee has photos");

  await device.photos.assets.trash({ photoIds: trashed });
  await signIn(page, person);
  await page.goto("/photos/trash");
  await expect.poll(() => allDrawn(page)).toBe(true);

  // Neither way out of the question deletes anything.
  await button(page, "Empty trash").click();
  await expect(question(page)).toContainText(
    "2 photos will be deleted for good. This can't be undone.",
  );
  await button(question(page), "Cancel").click();
  await expect(question(page)).toHaveCount(0);
  await button(page, "Empty trash").press("Enter");
  await expect(question(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(question(page)).toHaveCount(0);
  await expect(button(page, "Empty trash")).toBeFocused();
  expect(await namesOn("trash")).toEqual(trashed);
  await expect(photos(page)).toHaveCount(2);

  await button(page, "Empty trash").click();
  await button(question(page), "Empty trash").click();
  await expect(page.getByText("Deleting 2 photos")).toBeVisible();
  await expect(page.getByRole("heading", { name: "The trash is empty" })).toBeVisible();
  await expect(photos(page)).toHaveCount(0);
  await expect(button(page, "Empty trash")).toHaveCount(0);
  await expect(viewer(page)).toHaveCount(0);
  expect(await namesOn("trash")).toEqual([]);
  expect(await namesOn("timeline")).toEqual([kept]);
});

/** Waits until Dee's trash and timeline hold just these photos. */
const areOn = async (
  trash: Awaited<ReturnType<typeof namesOn>>,
  timeline: Awaited<ReturnType<typeof namesOn>>,
): Promise<void> => {
  await expect.poll(() => namesOn("trash")).toEqual(trash);
  expect(await namesOn("timeline")).toEqual(timeline);
};

test("asks only once what was asked before is done, about what is in the trash then", async ({
  page,
}) => {
  const { person, device } = dee();
  const [restored, ...others] = await namesOn("timeline");

  if (restored === undefined) throw new Error("Dee has photos");

  await device.photos.assets.trash({ photoIds: [restored, ...others] });

  const socket = await holdSocket(page);

  await signIn(page, person);
  await page.goto("/photos/trash");
  await expect(photos(page)).toHaveCount(FILES.length);
  await photos(page).first().hover();
  await page.getByRole("checkbox").first().click();
  socket.hold("changes");
  await button(page, "Restore").click();
  await expect.poll(socket.waiting).toBe(1);
  await button(page, "Empty trash").click();
  await expect(question(page).getByLabel("Looking what is in the trash")).toBeVisible();
  await expect(button(question(page), "Empty trash")).toBeDisabled();
  socket.release();
  await expect(question(page)).toContainText("2 photos will be deleted for good.");
  await button(question(page), "Empty trash").click();
  await expect(page.getByText("Deleting 2 photos")).toBeVisible();
  await areOn([], [restored]);
});

test("a look at the trash that ends late says nothing in the next question", async ({ page }) => {
  const { person, device } = dee();
  const all = await namesOn("timeline");

  await device.photos.assets.trash({ photoIds: all });

  const socket = await holdSocket(page);

  await signIn(page, person);
  await page.goto("/photos/trash");
  await expect(photos(page)).toHaveCount(FILES.length);
  socket.hold("answers");
  await button(page, "Empty trash").click();
  await expect.poll(socket.waiting).toBeGreaterThan(0);
  await page.keyboard.press("Escape");
  await expect(question(page)).toHaveCount(0);

  // The next question waits for this change, and the look before it ends first.
  await photos(page).first().hover();
  await page.getByRole("checkbox").first().click();
  await button(page, "Restore").click();
  await button(page, "Empty trash").click();
  await expect(question(page)).toBeVisible();
  await page.evaluate(() => {
    new MutationObserver(() => {
      if (document.body.textContent.includes("3 photos will be deleted")) {
        document.body.dataset["late"] = "true";
      }
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  socket.release();
  await expect(question(page)).toContainText("2 photos will be deleted for good.");
  await expect(page.locator("body")).not.toHaveAttribute("data-late");
});

test("deletes nothing that another device put in the trash since it asked", async ({ page }) => {
  const { person, device } = dee();
  const [first, second, third] = await namesOn("timeline");

  if (first === undefined || second === undefined || third === undefined) {
    throw new Error("Dee has three photos");
  }

  await device.photos.assets.trash({ photoIds: [first, second] });

  const socket = await holdSocket(page);

  await signIn(page, person);
  await page.goto("/photos/trash");
  await expect(photos(page)).toHaveCount(2);
  await button(page, "Empty trash").click();
  await expect(question(page)).toContainText("2 photos will be deleted for good.");

  // One goes out and one comes in, so there are as many as before.
  await device.photos.assets.restore({ photoIds: [first] });
  await device.photos.assets.trash({ photoIds: [third] });
  await expect(photos(page).last()).toHaveAttribute("data-tile", third);
  await expect(question(page)).toContainText("2 photos will be deleted for good.");

  // The answer doesn't reach the server at first, and the page says so.
  socket.hold("changes");
  await button(question(page), "Empty trash").click();
  await expect(question(page)).toHaveCount(0);
  await expect(page.getByText("Waiting to empty the trash")).toBeVisible();
  await expect.poll(socket.waiting).toBe(1);
  await device.photos.assets.trash({ photoIds: [first] });
  await expect(photos(page)).toHaveCount(3);
  socket.release();
  await expect(page.getByText("Deleting 1 photo")).toBeVisible();
  await expect(page.getByText("Waiting to empty the trash")).toHaveCount(0);
  await areOn([first, third], []);
  await expect(photos(page)).toHaveCount(2);
});

test("empties the trash once however often it is pressed, and says why it did not", async ({
  page,
}) => {
  const { person, device } = dee();
  const all = await namesOn("timeline");

  await device.photos.assets.trash({ photoIds: all });

  const socket = await holdSocket(page);

  await signIn(page, person);
  await page.goto("/photos/trash");
  await expect(photos(page)).toHaveCount(FILES.length);
  await button(page, "Empty trash").click();
  await expect(question(page)).toContainText("3 photos will be deleted for good.");
  socket.hold("changes");
  await button(question(page), "Empty trash").click();
  await expect.poll(socket.waiting).toBe(1);
  socket.refuse("The trash is stuck");
  await expect(page.getByText("The trash is stuck")).toBeVisible();
  await expect(page.getByText("Waiting to empty the trash")).toHaveCount(0);
  await areOn(all, []);

  // The question still hears a second press while it fades out.
  await button(page, "Empty trash").click();
  await expect(question(page)).toContainText("3 photos will be deleted for good.");
  await button(question(page), "Empty trash").dblclick();
  await expect(page.getByText("Deleting 3 photos")).toBeVisible();
  await expect(page.getByRole("heading", { name: "The trash is empty" })).toBeVisible();
  await expect(page.getByText("Waiting to empty the trash")).toHaveCount(0);
  await expect(page.getByText("Those photos are gone already")).toHaveCount(0);
  await areOn([], []);
});
