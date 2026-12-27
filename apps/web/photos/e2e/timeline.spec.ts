import { expect, test } from "@playwright/test";

import {
  drawnMonth,
  firstInView,
  idOf,
  madePhotos,
  openHarness,
  photos,
  scrollEnded,
  scrubber,
  selectedIds,
  viewIsDrawn,
  inTurn,
} from "./harness";

/** More photo buttons than any window shows with a window's worth of rows above and below. */
const MOST_TILES = 200;

test("scrolls 200,000 photos with only the rows near the view in the page", async ({ page }) => {
  await openHarness(page);
  await page.mouse.move(600, 500);

  let last = "";

  await inTurn(12, async () => {
    await page.mouse.wheel(0, 900);
    await expect.poll(async () => (await firstInView(page)).id).not.toBe(last);
    await expect.poll(() => viewIsDrawn(page)).toBe(true);

    const { id } = await firstInView(page);

    expect(await photos(page).count()).toBeLessThan(MOST_TILES);
    last = id;
  });

  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeGreaterThan(1e6);
});

test("draws each photo's blur while its image loads", async ({ page }) => {
  const { promise: held, resolve: release } = Promise.withResolvers<void>();

  // Every generated image becomes a request that this test answers when it is ready to.
  await page.addInitScript(() => {
    new MutationObserver(() => {
      const images = document.querySelectorAll<HTMLImageElement>('[data-tile] img[src^="data:"]');

      for (const image of images) image.src = "/photos/held-image";
    }).observe(document, { childList: true, subtree: true });
  });

  await page.route("**/photos/held-image", async (route) => {
    await held;
    await route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="3"/>',
    });
  });

  await openHarness(page, { count: 2000 });

  const image = page.locator("[data-tile] img").first();

  await expect(image).toHaveCSS("background-image", /^url\("data:image\/png/u);
  expect(await image.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBe(0);
  release();
  await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBe(4);
});

test("one drag of the scrubber reaches any month, and says which", async ({ page }) => {
  await openHarness(page);

  const slider = scrubber(page);
  const box = await slider.boundingBox();

  if (box === null) throw new Error("The scrubber is not on the page");

  await expect(slider).toHaveAttribute("aria-valuetext", "December 2026");

  const x = box.x + box.width - 4;

  await page.mouse.move(x, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(x, box.y + box.height * 0.6, { steps: 8 });

  const month = await drawnMonth(page);

  expect(month).not.toBe("December 2026");
  await expect(page.locator("[data-slot=date-scrubber]")).toContainText(month.slice(0, 3));
  await page.mouse.up();
  await expect.poll(() => viewIsDrawn(page)).toBe(true);
  // The month holds while it and its neighbours load.
  await expect(slider).toHaveAttribute("aria-valuetext", month);

  await page.mouse.move(x, box.y + box.height * 0.6);
  await page.mouse.down();
  await page.mouse.move(x, box.y + box.height + 200, { steps: 4 });
  await page.mouse.up();
  await expect(slider).toHaveAttribute("aria-valuetext", "January 2012");
  await expect.poll(() => viewIsDrawn(page)).toBe(true);

  expect(
    await page.evaluate(() => window.scrollY + window.innerHeight - document.body.scrollHeight),
  ).toBeGreaterThan(-2);
});

test("what a person looks at stays put while the photos above it load", async ({ page }) => {
  // Slow pages, so the months above the view are estimates when it moves up past them.
  await openHarness(page, { count: 60_000, delay: 250 });
  await scrubber(page).focus();
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowUp");
  await expect.poll(() => viewIsDrawn(page)).toBe(true);
  await page.mouse.move(600, 500);

  let moved = 0;

  await inTurn(14, async () => {
    await page.mouse.wheel(0, -350);
    await page.waitForTimeout(60);

    const before = await firstInView(page);
    const scrolled = await page.evaluate(() => window.scrollY);

    await page.waitForTimeout(350);

    const top = await page
      .locator(`[data-tile="${before.id}"]`)
      .evaluateAll(([tile]) => tile?.getBoundingClientRect().top ?? null);

    if (before.id !== "") expect(Math.abs((top ?? 0) - before.top)).toBeLessThanOrEqual(1);

    if ((await page.evaluate(() => window.scrollY)) !== scrolled) moved += 1;
  });

  // The page did move to make up for estimates that were off, so the check above means something.
  expect(moved).toBeGreaterThan(0);
});

test("the mouse selects: the check, more photos, and a range with Shift", async ({ page }) => {
  await openHarness(page, { count: 5000 });

  const ids = (await madePhotos(page, 3)).map(({ id }) => id);
  const first = photos(page).nth(1);
  const check = page.getByRole("checkbox", { name: /^Select \w+, December \d+, 2026/u }).nth(1);

  await expect(check).toHaveCSS("opacity", "0");
  await first.hover();
  await expect(check).toHaveCSS("opacity", "1");
  await check.click();
  await expect(check).toBeChecked();
  await expect(page.getByText("1 selected")).toBeAttached();
  // A click leaves nothing focused.
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe("BODY");

  await photos(page).nth(3).click();
  expect(await selectedIds(page)).toEqual([ids[1], ids[3]]);
  await photos(page)
    .nth(7)
    .click({ modifiers: ["Shift"] });
  expect(await selectedIds(page)).toEqual([ids[1], ...ids.slice(3, 8)]);
  await photos(page)
    .nth(5)
    .click({ modifiers: ["Shift"] });
  expect(await selectedIds(page)).toEqual([ids[1], ...ids.slice(3, 6)]);
  await expect(page.locator("main")).toHaveAttribute("data-opened", "");

  await page.getByRole("button", { name: "Clear selection" }).click();
  expect(await selectedIds(page)).toHaveLength(0);

  await first.click();
  await expect(page.locator("main")).toHaveAttribute("data-opened", await idOf(first));
});

test("the keyboard moves, selects, opens, and clears", async ({ page }) => {
  await openHarness(page, { count: 5000 });

  const focused = page.locator("[data-tile]:focus");

  const ids = await photos(page).evaluateAll((all) =>
    all.slice(0, 6).map((tile) => tile.getAttribute("data-tile") ?? ""),
  );

  await page.keyboard.press("ArrowRight");
  await expect(focused).toHaveAttribute("data-tile", ids[0] ?? "");
  await page.keyboard.press("ArrowRight");
  await expect(focused).toHaveAttribute("data-tile", ids[1] ?? "");
  await page.keyboard.press("Space");
  expect(await selectedIds(page)).toEqual([ids[1]]);
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("Shift+ArrowRight");
  expect(await selectedIds(page)).toEqual(ids.slice(1, 4));
  await page.keyboard.press("Shift+ArrowLeft");
  expect(await selectedIds(page)).toEqual(ids.slice(1, 3));
  await page.keyboard.press("Escape");
  expect(await selectedIds(page)).toEqual([]);
  await expect(focused).toHaveAttribute("data-tile", ids[2] ?? "");
  await page.keyboard.press("Enter");
  await expect(page.locator("main")).toHaveAttribute("data-opened", ids[2] ?? "");

  // Down past the end of the window: the page follows, and the focus is never lost.
  await inTurn(25, async () => {
    await page.keyboard.press("ArrowDown");
    await expect(focused).toBeInViewport({ ratio: 1 });
  });

  // The focused photo stays in the page when the page scrolls far from it.
  const far = await idOf(focused);

  await page.mouse.move(600, 500);
  await page.mouse.wheel(0, 9000);
  await scrollEnded(page);
  await expect.poll(() => viewIsDrawn(page)).toBe(true);
  await expect(focused).toHaveAttribute("data-tile", far);
  await page.keyboard.press("ArrowRight");
  await expect(focused).toBeInViewport({ ratio: 1 });
});

test("a screen reader gets months, rows, photos by name, and one stop for Tab", async ({
  page,
}) => {
  await openHarness(page, { count: 5000 });

  const grid = page.getByRole("grid", { name: "December 2026" });

  await expect(page.getByRole("heading", { name: "December 2026" })).toBeVisible();
  await expect(grid).toHaveAttribute("aria-multiselectable", "true");
  await expect(grid.getByRole("row").first()).toHaveAttribute("aria-rowindex", "1");
  await expect(
    grid.getByRole("button", { name: /^(?:Photo|Video|Favorite).*December \d+, 2026/u }).first(),
  ).toBeVisible();

  await expect(page.locator('[data-tile][tabindex="0"]')).toHaveCount(1);
  await expect(page.locator('[data-tile][tabindex="0"]')).toHaveAttribute(
    "data-tile",
    await idOf(photos(page).first()),
  );
});

test("photos that arrive as the arrow keys scroll do not undo the scroll", async ({ page }) => {
  await openHarness(page, { count: 5000 });

  await inTurn(40, async () => {
    await page.keyboard.press("ArrowDown");

    // Read at once, while the photos this row uncovered are on their way.
    const away = await page.evaluate(() => {
      const box = document.activeElement?.getBoundingClientRect();

      return box === undefined ? null : Math.max(0, 56 - box.top, box.bottom - window.innerHeight);
    });

    expect(away).toBe(0);
  });
});

test("a new window width keeps the place", async ({ page }) => {
  await openHarness(page, { count: 20_000 });
  await scrubber(page).focus();
  await page.keyboard.press("PageDown");
  await expect.poll(() => viewIsDrawn(page)).toBe(true);
  await page.mouse.move(600, 500);
  await page.mouse.wheel(0, 700);
  await scrollEnded(page);

  const before = await firstInView(page);

  await page.setViewportSize({ width: 900, height: 900 });
  await expect.poll(() => viewIsDrawn(page)).toBe(true);
  await expect(page.locator(`[data-tile="${before.id}"]`)).toBeInViewport();
});
