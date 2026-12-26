import { expect, test } from "@playwright/test";
import type { CDPSession, Page } from "@playwright/test";

import {
  allSelected,
  arrivalsBy,
  drawnMonth,
  editPhotos,
  firstInView,
  idOf,
  idsInView,
  madePhotos,
  openHarness,
  photos,
  scrubber,
  selectedIds,
  viewIsDrawn,
  inTurn,
} from "./harness";

type Point = readonly [x: number, y: number];

/** Fingers, moved by the browser's own input so holds, drags, and scrolls are real ones. */
const fingerOn = async (page: Page) => {
  const session: CDPSession = await page.context().newCDPSession(page);

  const send = (type: "touchStart" | "touchMove" | "touchEnd", points: ReadonlyArray<Point>) =>
    session.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: points.map(([x, y], id) => ({ x, y, id })),
    });

  return {
    down: (x: number, y: number) => send("touchStart", [[x, y]]),
    /** Puts a second finger down beside the first. */
    both: (first: Point, second: Point) => send("touchStart", [first, second]),
    move: (x: number, y: number) => send("touchMove", [[x, y]]),
    up: () => send("touchEnd", []),
    swipe: (x: number, y: number, by: number) =>
      session.send("Input.synthesizeScrollGesture", { x, y, yDistance: by, speed: 3000 }),
  };
};

/** Longer than a long press takes. */
const HOLD_MS = 650;

const middleOf = async (page: Page, index: number): Promise<readonly [number, number]> => {
  const box = await photos(page).nth(index).boundingBox();

  if (box === null) throw new Error("The photo is not on the page");

  return [box.x + box.width / 2, box.y + box.height / 2];
};

test("swipes through the photos", async ({ page }) => {
  await openHarness(page);

  const finger = await fingerOn(page);

  await inTurn(4, async () => {
    await finger.swipe(200, 600, -1500);
    await expect.poll(() => viewIsDrawn(page)).toBe(true);
    expect(await photos(page).count()).toBeLessThan(150);
  });

  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(4000);
  expect(await selectedIds(page)).toEqual([]);
});

test("a long press selects, then a tap adds, and a tap alone opens", async ({ page }) => {
  await openHarness(page, { count: 5000 });

  const finger = await fingerOn(page);
  const held = await idOf(photos(page).nth(1));

  await finger.down(...(await middleOf(page, 1)));
  await expect.poll(() => selectedIds(page)).toEqual([held]);
  await finger.up();
  // Lifting the finger is not a tap that would take the photo out again.
  await page.waitForTimeout(150);
  expect(await selectedIds(page)).toEqual([held]);

  await photos(page).nth(3).tap();
  await expect.poll(() => selectedIds(page)).toHaveLength(2);
  await expect(page.locator("main")).toHaveAttribute("data-opened", "");

  await page.getByRole("button", { name: "Clear selection" }).tap();
  await expect.poll(() => selectedIds(page)).toEqual([]);

  const opened = await idOf(photos(page).nth(2));

  await photos(page).nth(2).tap();
  await expect(page.locator("main")).toHaveAttribute("data-opened", opened);
});

test("a finger that moves scrolls and selects nothing", async ({ page }) => {
  await openHarness(page, { count: 5000 });

  const finger = await fingerOn(page);
  const [x, y] = await middleOf(page, 4);

  await finger.down(x, y);
  await finger.move(x, y - 30);
  await finger.move(x, y - 90);
  await page.waitForTimeout(700);
  await finger.up();
  expect(await selectedIds(page)).toEqual([]);
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
});

test("the scrubber shows on a scroll and drags to any month", async ({ page }) => {
  await openHarness(page);

  const finger = await fingerOn(page);
  const slider = scrubber(page);
  const handle = slider.locator("> div > span").first();
  const { height, width } = page.viewportSize() ?? { height: 0, width: 0 };

  await expect(handle).toHaveCSS("opacity", "0");
  await finger.swipe(200, 600, -400);
  await expect(handle).toHaveCSS("opacity", "1");

  const thumb = await handle.boundingBox();

  if (thumb === null) throw new Error("The scrubber's handle is not on the page");

  await finger.down(width - 12, thumb.y + thumb.height / 2);

  await inTurn(8, async (step) => {
    await finger.move(width - 12, thumb.y + (step / 8) * height * 0.6);
  });

  const month = await drawnMonth(page);

  expect(month).not.toBe("December 2026");
  await finger.up();
  await expect.poll(() => viewIsDrawn(page)).toBe(true);
  await expect(slider).toHaveAttribute("aria-valuetext", month);
  await expect(handle).toHaveCSS("opacity", "0");
});

test("a long press where the check is selects once", async ({ page }) => {
  await openHarness(page, { count: 5000 });

  const finger = await fingerOn(page);
  const box = await photos(page).nth(1).boundingBox();
  const held = await idOf(photos(page).nth(1));

  if (box === null) throw new Error("The photo is not on the page");

  await finger.down(box.x + 18, box.y + 18);
  await expect.poll(() => selectedIds(page)).toEqual([held]);
  await finger.up();
  await page.waitForTimeout(150);
  expect(await allSelected(page)).toEqual([held]);
});

test("Space acts on the photo with the focus, not on the one held before", async ({ page }) => {
  await openHarness(page, { count: 5000 });
  await page.keyboard.press("ArrowRight");

  const focused = await idOf(page.locator("[data-tile]:focus"));
  const held = await idOf(photos(page).nth(4));
  const finger = await fingerOn(page);

  await finger.down(...(await middleOf(page, 4)));
  await expect.poll(() => selectedIds(page)).toEqual([held]);

  // The finger is still down: lifting it takes the focus away.
  await expect(page.locator("[data-tile]:focus")).toHaveAttribute("data-tile", focused);
  await page.keyboard.press("Space");
  expect([...(await allSelected(page))].toSorted()).toEqual([focused, held].toSorted());
  await page.keyboard.press("Space");
  expect(await allSelected(page)).toEqual([held]);
  await finger.up();
});

test("no long press begins as a scroll stops, with two fingers, or on a page that moves", async ({
  page,
}) => {
  await openHarness(page, { count: 5000 });

  const finger = await fingerOn(page);
  const at = await middleOf(page, 4);

  await finger.down(...at);
  await finger.both(at, [at[0] + 90, at[1] + 90]);
  await page.waitForTimeout(HOLD_MS);
  await finger.up();
  expect(await allSelected(page)).toEqual([]);

  // Without waiting for the scroll to be over by any time a finger could need.
  await page.evaluate(() => window.scrollBy(0, 200));
  await finger.down(...at);
  await page.waitForTimeout(HOLD_MS);
  await finger.up();
  expect(await allSelected(page)).toEqual([]);

  await finger.down(...at);
  await page.waitForTimeout(150);
  await page.evaluate(() => window.scrollBy(0, 300));
  await page.waitForTimeout(HOLD_MS);
  await finger.up();
  expect(await allSelected(page)).toEqual([]);
  await expect(page.locator("main")).toHaveAttribute("data-opened", "");
});

test("a tap acts on the photo it began on, or on none", async ({ page }) => {
  await openHarness(page, { count: 5000 });

  const finger = await fingerOn(page);
  const [newest] = await madePhotos(page, 1);

  if (newest === undefined) throw new Error("The collection is empty");

  const under = await idOf(photos(page).nth(4));

  await finger.down(...(await middleOf(page, 4)));
  await editPhotos(page, arrivalsBy(newest, 3));
  await expect(page.locator('[data-tile="new-0"]')).toBeAttached();
  expect(await idOf(photos(page).nth(4))).not.toBe(under);
  await finger.up();
  await page.waitForTimeout(150);
  await expect(page.locator("main")).toHaveAttribute("data-opened", "");
  expect(await allSelected(page)).toEqual([]);
});

test("turned back and forth, it shows the same photos", async ({ page }) => {
  await openHarness(page, { count: 20_000 });
  await page.evaluate(() => window.scrollTo(0, 12_000));
  await expect.poll(() => viewIsDrawn(page)).toBe(true);

  const { height, width } = page.viewportSize() ?? { height: 0, width: 0 };
  const before = await idsInView(page);
  const first = await firstInView(page);

  await inTurn(4, async () => {
    await page.setViewportSize({ width: height, height: width });
    await expect.poll(() => viewIsDrawn(page)).toBe(true);
    await page.setViewportSize({ width, height });
    await expect.poll(() => viewIsDrawn(page)).toBe(true);
  });

  await expect.poll(() => firstInView(page)).toEqual(first);
  expect(await idsInView(page)).toEqual(before);
});
