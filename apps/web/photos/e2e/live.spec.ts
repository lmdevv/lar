import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

import {
  allSelected,
  arrivalsBy,
  drawnMonth,
  editPhotos,
  firstInView,
  idOf,
  idsInView,
  inTurn,
  loadedTiles,
  madePhotos,
  openHarness,
  photos,
  scrollEnded,
  scrubber,
  topOf,
  viewIsDrawn,
} from "./harness";
import type { MadePhoto } from "./harness";

/** The photo with the focus. */
const focused = (page: Page): Locator => page.locator("[data-tile]:focus");

const madeAs = (made: ReadonlyArray<MadePhoto>, id: string): MadePhoto => {
  const found = made.find((photo) => photo.id === id);

  if (found === undefined) throw new Error(`${id} was not made`);

  return found;
};

/** Selects the first photo, goes six months down, and picks through to the first photo there. */
const pickSixMonths = async (page: Page): Promise<string> => {
  await photos(page).first().hover();
  await page.getByRole("checkbox").first().click();
  await scrubber(page).focus();
  await inTurn(6, () => page.keyboard.press("ArrowDown"));
  await expect.poll(() => viewIsDrawn(page)).toBe(true);

  const { id } = await firstInView(page);

  await page.locator(`[data-tile="${id}"]`).click({ modifiers: ["Shift"] });

  return id;
};

const gathered = (page: Page): Promise<void> =>
  expect(page.getByRole("status", { name: "Selecting" })).toHaveCount(0, { timeout: 20_000 });

test("a range across months that are not loaded gathers exactly its photos", async ({ page }) => {
  await openHarness(page, { count: 20_000, delay: 60 });

  const end = await pickSixMonths(page);

  await gathered(page);

  const made = (await madePhotos(page, 8)).map(({ id }) => id);
  const expected = made.slice(0, made.indexOf(end) + 1);

  // The photos of six whole months: far more than the page has ever drawn at once.
  expect(expected.length).toBeGreaterThan(200);
  expect([...(await allSelected(page))].toSorted()).toEqual(expected.toSorted());
});

test("a range that loads is the one picked, whatever changes meanwhile", async ({ page }) => {
  await openHarness(page, { count: 20_000, delay: 250 });

  const made = await madePhotos(page, 8);
  const [first, second, third] = made;

  if (first === undefined || second === undefined || third === undefined) {
    throw new Error("The collection is empty");
  }

  const end = await pickSixMonths(page);

  await expect(page.getByRole("status", { name: "Selecting" })).toHaveCount(1);

  // One more photo picked on its own, and one of the range taken out.
  const ids = made.map(({ id }) => id);
  const extra = ids[ids.indexOf(end) + 2] ?? "";

  await page.locator(`[data-tile="${extra}"]`).click();

  await editPhotos(page, [
    ...arrivalsBy(second, 3),
    { kind: "remove", month: third.month, id: third.id },
    { kind: "remove", month: madeAs(made, end).month, id: end },
  ]);

  await expect(page.locator(`[data-tile="${end}"]`)).toHaveCount(0);
  await expect(page.getByRole("status", { name: "Selecting" })).toHaveCount(1);
  await gathered(page);

  const expected = [...ids.slice(0, ids.indexOf(end)), extra].filter((id) => id !== third.id);

  expect([...(await allSelected(page))].toSorted()).toEqual(expected.toSorted());
});

test("a selected photo that is gone is no longer selected", async ({ page }) => {
  await openHarness(page, { count: 5000 });

  const [first, second] = await madePhotos(page, 1);

  if (first === undefined || second === undefined) throw new Error("The collection is empty");

  await photos(page).first().hover();
  await page.getByRole("checkbox").first().click();
  await photos(page).nth(1).click();
  await editPhotos(page, [{ kind: "remove", month: first.month, id: first.id }]);
  await expect(page.getByText("1 selected")).toBeAttached();
  expect(await allSelected(page)).toEqual([second.id]);
  await editPhotos(page, [{ kind: "remove", month: second.month, id: second.id }]);
  await expect(page.getByRole("toolbar", { name: "Selection" })).toHaveCount(0);
});

test("no range starts from a photo that is gone, or was taken out", async ({ page }) => {
  await openHarness(page, { count: 150, months: 1 });

  const made = await madePhotos(page, 1);
  const [first, second, third, fourth] = made;
  const fifth = made[4];

  if (!first || !second || !third || !fourth || !fifth) throw new Error("The month is too small");

  const tile = ({ id }: MadePhoto) => page.locator(`[data-tile="${id}"]`);

  await tile(first).hover();
  await page.getByRole("checkbox").first().click();
  await tile(fourth).click();
  await editPhotos(page, [{ kind: "remove", month: fourth.month, id: fourth.id }]);
  await expect(tile(fourth)).toHaveCount(0);
  await tile(second).click({ modifiers: ["Shift"] });
  expect(await allSelected(page)).toEqual([first.id, second.id]);

  await tile(second).click();
  await tile(fifth).click({ modifiers: ["Shift"] });
  expect(await allSelected(page)).toEqual([first.id, fifth.id]);
});

test("a selected photo that left a month loaded in part is not selected any more", async ({
  page,
}) => {
  await openHarness(page, { count: 5000, months: 1 });

  const [first, second] = await madePhotos(page, 1);

  if (first === undefined || second === undefined) throw new Error("The collection is empty");

  await photos(page).first().hover();
  await page.getByRole("checkbox").first().click();
  await editPhotos(page, [{ kind: "remove", month: first.month, id: first.id }]);
  await expect(page.getByRole("toolbar", { name: "Selection" })).toHaveCount(0);
  await page.locator(`[data-tile="${second.id}"]`).click();
  await expect(page.locator("main")).toHaveAttribute("data-opened", second.id);
  expect(await allSelected(page)).toEqual([]);
});

test("a click while the page catches up brings no deleted photo back", async ({ page }) => {
  await openHarness(page, { count: 20_000, months: 12, delay: 0 });
  await photos(page).first().hover();
  await page.getByRole("checkbox").first().click();
  await scrubber(page).focus();
  await page.keyboard.press("End");
  await expect.poll(() => viewIsDrawn(page)).toBe(true);
  await photos(page)
    .last()
    .click({ modifiers: ["Shift"] });
  await gathered(page);
  await scrubber(page).focus();
  await page.keyboard.press("Home");
  await expect.poll(() => viewIsDrawn(page)).toBe(true);

  const [, gone, clicked] = await madePhotos(page, 1);

  if (gone === undefined || clicked === undefined) throw new Error("The month is too small");

  const session = await page.context().newCDPSession(page);

  // Slow enough that the page draws without the photo well before the selection is up to date.
  await session.send("Emulation.setCPUThrottlingRate", { rate: 6 });

  const inTime = await page.evaluate(
    ([month = "", id = "", other = ""]) =>
      new Promise<boolean>((resolve) => {
        const { port1, port2 } = new MessageChannel();
        const until = performance.now() + 4000;

        port1.addEventListener("message", () => {
          const waits = window.timelineHarness?.selected().includes(id) === true;

          if (document.querySelector(`[data-tile="${id}"]`) === null && waits) {
            document.querySelector<HTMLElement>(`[data-tile="${other}"]`)?.click();
            resolve(true);
          } else if (performance.now() > until) resolve(false);
          else port2.postMessage(null);
        });

        port1.start();
        window.timelineHarness?.edit([{ kind: "remove", month, id }]);
        port2.postMessage(null);
      }),
    [gone.month, gone.id, clicked.id],
  );

  await session.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  expect(inTime).toBe(true);
  await expect.poll(async () => (await allSelected(page)).includes(clicked.id)).toBe(false);
  await expect.poll(async () => (await allSelected(page)).includes(gone.id)).toBe(false);
});

test("Shift and an arrow pick nothing with no photo to step from", async ({ page }) => {
  await openHarness(page, { count: 5000, months: 2 });
  await photos(page).nth(2).hover();
  await page.getByRole("checkbox").nth(2).click();

  const picked = await allSelected(page);

  await page.mouse.move(600, 500);
  await page.mouse.wheel(0, 9000);
  await scrollEnded(page);
  await expect.poll(() => viewIsDrawn(page)).toBe(true);
  await page.keyboard.press("Shift+ArrowDown");
  await expect(focused(page)).toBeInViewport({ ratio: 1 });
  expect(picked).toHaveLength(1);
  expect(await allSelected(page)).toEqual(picked);
});

test("a key brings a photo out of view back, and only then acts on it, once", async ({ page }) => {
  await openHarness(page, { count: 5000, months: 1 });

  const made = await madePhotos(page, 1);
  const later = made[150];

  await inTurn(3, () => page.keyboard.press("ArrowRight"));

  const id = await idOf(focused(page));
  const { month } = madeAs(made, id);

  await editPhotos(page, [{ kind: "redate", month, id, takenAt: later?.takenAt ?? 0 }]);
  await expect(focused(page)).toHaveAttribute("data-tile", id);
  await expect(focused(page)).not.toBeInViewport();
  await page.keyboard.press("Space");
  await expect(focused(page)).toBeInViewport({ ratio: 1 });
  await expect(focused(page)).toHaveAttribute("data-tile", id);
  expect(await allSelected(page)).toEqual([]);

  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await expect(focused(page)).not.toBeInViewport();
  await page.keyboard.press("Enter");
  await expect(focused(page)).toBeInViewport({ ratio: 1 });
  await expect(page.locator("main")).toHaveAttribute("data-opened", "");

  // Held down, it repeats.
  await page.keyboard.down("Space");
  await page.keyboard.down("Space");
  await page.keyboard.up("Space");
  expect(await allSelected(page)).toEqual([id]);
});

test("a drag of the date bar ends when the bar goes or the pointer is lost", async ({ page }) => {
  await openHarness(page, { count: 150, months: 1 });

  const made = await madePhotos(page, 1);
  const most = made.slice(5);
  const slider = scrubber(page);
  const bar = page.locator("[data-slot=date-scrubber]");
  const scrolled = () => page.evaluate(() => window.scrollY);

  const grab = async (): Promise<{ readonly x: number; readonly y: number }> => {
    const box = await slider.boundingBox();

    if (box === null) throw new Error("There is no date bar");

    const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };

    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    // The capture begins with the next move.
    await page.mouse.move(at.x, at.y + 1);
    await expect(bar).toHaveAttribute("data-dragging", "true");

    return at;
  };

  const staysPut = async ({ x, y }: { readonly x: number; readonly y: number }): Promise<void> => {
    await expect(bar).not.toHaveAttribute("data-dragging");

    const before = await scrolled();

    await page.mouse.move(x, y + 150, { steps: 3 });
    await drawnMonth(page);
    expect(await scrolled()).toBe(before);
  };

  // The pointer is let go of where the page does not hear it.
  const lost = await grab();

  await slider.evaluate((element) =>
    element.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, buttons: 0 })),
  );

  await staysPut(lost);
  await page.mouse.up();

  const taken = await grab();

  await slider.evaluate((element) => element.releasePointerCapture(1));
  await page.mouse.move(taken.x - 300, taken.y);
  await staysPut(taken);
  await page.mouse.up();

  // So few photos are left that there is nothing to scroll, and then they are back.
  const gone = await grab();

  await editPhotos(
    page,
    most.map(({ month, id }) => ({ kind: "remove", month, id })),
  );

  await expect(slider).toHaveCount(0);
  await page.mouse.up();
  await editPhotos(page, arrivalsBy(madeAs(made, made[0]?.id ?? ""), 150));
  await expect(slider).toBeVisible();
  await staysPut(gone);
});

test("a month is busy only while photos in view are on their way", async ({ page }) => {
  await openHarness(page, { count: 5000, months: 1, delay: 700 });

  const busy = page.locator("[aria-busy=true]");

  await expect.poll(() => viewIsDrawn(page)).toBe(true);
  // Most of the month is not loaded, and nothing asks for it.
  await expect(busy).toHaveCount(0);
  await scrubber(page).focus();
  await page.keyboard.press("End");
  await expect(busy).toHaveCount(1);
});

test("the tiles of a range go once it is whole, and it stays selected", async ({ page }) => {
  await openHarness(page, { count: 60_000, months: 120, delay: 0 });
  await photos(page).first().hover();
  await page.getByRole("checkbox").first().click();
  await scrubber(page).focus();
  await page.keyboard.press("End");
  await expect.poll(() => viewIsDrawn(page)).toBe(true);

  const { id } = await firstInView(page);

  await page.locator(`[data-tile="${id}"]`).click({ modifiers: ["Shift"] });
  await gathered(page);
  await expect.poll(() => loadedTiles(page)).toBeLessThan(20_000);
  expect((await allSelected(page)).length).toBeGreaterThan(50_000);
});

test("the focus stays on its photo, or on the next one once it is gone", async ({ page }) => {
  await openHarness(page, { count: 5000 });

  const made = await madePhotos(page, 4);

  await inTurn(8, () => page.keyboard.press("ArrowRight"));

  const [first] = made;
  const on = made[7];
  const next = made[8];

  if (first === undefined || on === undefined || next === undefined) {
    throw new Error("The month is too small");
  }

  await expect(focused(page)).toHaveAttribute("data-tile", on.id);

  // Every row is filled anew, for another width and with photos ahead of it.
  await page.setViewportSize({ width: 700, height: 900 });
  await expect(focused(page)).toHaveAttribute("data-tile", on.id);
  await editPhotos(page, arrivalsBy(first, 3));
  await expect(page.locator('[data-tile="new-0"]')).toBeAttached();
  await expect(focused(page)).toHaveAttribute("data-tile", on.id);

  await editPhotos(page, [{ kind: "remove", month: on.month, id: on.id }]);
  await expect(focused(page)).toHaveAttribute("data-tile", next.id);
  await page.keyboard.press("ArrowLeft");
  await expect(focused(page)).toHaveAttribute("data-tile", made[6]?.id ?? "");
  await page.keyboard.press("ArrowDown");
  await expect(focused(page)).toBeInViewport({ ratio: 1 });

  // The month is loaded again under the focus.
  const kept = await idOf(focused(page));

  await editPhotos(page, [{ kind: "unload", month: on.month }]);
  await expect(focused(page)).toHaveAttribute("data-tile", kept);
});

test("a clicked photo that is gone at once leaves nothing focused", async ({ page }) => {
  await openHarness(page, { count: 5000 });

  const [first] = await madePhotos(page, 1);

  if (first === undefined) throw new Error("The collection is empty");

  // In the click itself, before the page lets go of the focus the click gave.
  await page.evaluate(({ month, id }) => {
    document.addEventListener(
      "click",
      () => window.timelineHarness?.edit([{ kind: "remove", month, id }]),
      { once: true },
    );
  }, first);

  await photos(page).first().click();
  await expect(page.locator(`[data-tile="${first.id}"]`)).toHaveCount(0);
  await drawnMonth(page);
  await expect(focused(page)).toHaveCount(0);
});

test("photos that arrive in the month a person jumped to do not push it away", async ({ page }) => {
  await openHarness(page, { count: 20_000 });
  await scrubber(page).focus();
  await page.keyboard.press("PageDown");
  await expect.poll(() => viewIsDrawn(page)).toBe(true);

  const { id, top } = await firstInView(page);
  const made = await madePhotos(page, 14);
  const newest = made.find(({ month }) => month === madeAs(made, id).month);

  if (newest === undefined) throw new Error("The month is empty");

  await editPhotos(page, arrivalsBy(newest, 50));
  await expect.poll(async () => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await expect(page.locator('[data-tile="new-0"]')).toBeAttached();
  expect(Math.abs(((await topOf(page, id)) ?? Number.NaN) - top)).toBeLessThanOrEqual(1);
});

test("a new date for the first photo in view does not take the page with it", async ({ page }) => {
  await openHarness(page, { count: 60_000 });
  await page.mouse.move(600, 500);
  await page.mouse.wheel(0, 3000);
  await scrollEnded(page);
  await expect.poll(() => viewIsDrawn(page)).toBe(true);

  const [first = "", ...others] = await idsInView(page);
  const made = await madePhotos(page, 6);
  const moved = madeAs(made, first);
  const later = made[made.indexOf(moved) + 90];

  await editPhotos(page, [
    { kind: "redate", month: moved.month, id: first, takenAt: later?.takenAt ?? 0 },
  ]);

  await expect.poll(async () => (await idsInView(page)).includes(first)).toBe(false);

  const now = await idsInView(page);

  expect(others.filter((id) => now.includes(id)).length).toBeGreaterThan(others.length * 0.7);
});

for (const [months, count] of [
  [1, 5000],
  [1500, 30_000],
] as const) {
  test(`the date bar's End is the end, with ${months} months`, async ({ page }) => {
    await openHarness(page, { count, months });

    const slider = scrubber(page);
    const max = (await slider.getAttribute("aria-valuemax")) ?? "";

    const short = () =>
      page.evaluate(() =>
        Math.abs(window.scrollY + window.innerHeight - document.documentElement.scrollHeight),
      );

    await slider.focus();
    await page.keyboard.press("End");
    await expect.poll(() => viewIsDrawn(page)).toBe(true);
    await expect.poll(short).toBeLessThanOrEqual(1);
    await expect(slider).toHaveAttribute("aria-valuenow", max);
    await page.keyboard.press("ArrowDown");
    await expect(slider).toHaveAttribute("aria-valuenow", max);
    expect(await short()).toBeLessThanOrEqual(1);
    await page.keyboard.press("ArrowUp");
    await expect(slider).toHaveAttribute("aria-valuenow", String(Math.max(0, Number(max) - 1)));
    await page.keyboard.press("Home");
    await expect(slider).toHaveAttribute("aria-valuenow", "0");
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
  });
}

test("the date bar goes a month for each key, however fast they come", async ({ page }) => {
  await openHarness(page, { count: 60_000 });
  await scrubber(page).focus();

  // All within one task, as a page that is busy hears them.
  await page.evaluate(() => {
    for (let press = 0; press < 20; press += 1) {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
    }
  });

  await drawnMonth(page);
  await expect(scrubber(page)).toHaveAttribute("aria-valuenow", "20");
});

test("Tab enters at the first photo in view after a jump, and moves nothing", async ({ page }) => {
  await openHarness(page, { count: 20_000 });
  await scrubber(page).focus();
  await page.keyboard.press("PageDown");
  await expect.poll(() => viewIsDrawn(page)).toBe(true);
  await scrollEnded(page);

  const { id } = await firstInView(page);
  const scrolled = await page.evaluate(() => window.scrollY);

  await page.keyboard.press("Shift+Tab");
  await expect(focused(page)).toHaveAttribute("data-tile", id);
  expect(await page.evaluate(() => window.scrollY)).toBe(scrolled);
});

test("the bar under the selection bar can't be reached", async ({ page }) => {
  await openHarness(page, { count: 5000 });

  const home = page.getByRole("link", { name: "Lar Photos" });

  const focusHome = () =>
    home.evaluate((link) => {
      link.focus();

      return document.activeElement === link;
    });

  expect(await focusHome()).toBe(true);
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Space");
  await expect(page.getByRole("toolbar", { name: "Selection" })).toBeVisible();
  expect(await focusHome()).toBe(false);
  await page.keyboard.press("Shift+Tab");
  await expect(page.locator("a:focus")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect.poll(focusHome).toBe(true);
});

test("keeps a bounded number of tiles that nothing shows", async ({ page }) => {
  await openHarness(page, { count: 200_000, delay: 0 });
  await scrubber(page).focus();

  await inTurn(30, async () => {
    await page.keyboard.press("ArrowDown");
    await expect.poll(() => viewIsDrawn(page)).toBe(true);
  });

  // 10,000 to spare, and the few months around the view.
  expect(await loadedTiles(page)).toBeLessThan(20_000);
});

test.describe("in Thai", () => {
  test.use({ locale: "th-TH" });

  test("dates are in the Gregorian calendar", async ({ page }) => {
    await openHarness(page, { count: 5000 });
    await expect(page.getByRole("heading", { level: 2 }).first()).toHaveText("ธันวาคม 2026");
    await expect(photos(page).first()).toHaveAttribute("aria-label", /2026/u);
    await expect(scrubber(page)).toHaveAttribute("aria-valuetext", "ธันวาคม 2026");
  });
});

test("photos that arrive wait for the selection to end, and move none from under the pointer", async ({
  page,
}) => {
  await openHarness(page, { count: 300, months: 1 });

  const made = await madePhotos(page, 1);
  const [first, second, , , fifth] = made;

  if (first === undefined || second === undefined || fifth === undefined) {
    throw new Error("The month is too small");
  }

  await photos(page).nth(1).hover();
  await page.getByRole("checkbox").nth(1).click();

  // The rows fill anew around a photo that is gone, and hold from then on.
  await editPhotos(page, [{ kind: "remove", month: first.month, id: first.id }]);
  await expect(page.locator(`[data-tile="${first.id}"]`)).toHaveCount(0);

  const box = await photos(page).nth(7).boundingBox();

  if (box === null) throw new Error("The photo is not in the page");

  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];

  const under = () =>
    page.evaluate(
      ([left = 0, top = 0]) =>
        document
          .elementFromPoint(left, top)
          ?.closest("[role=gridcell]")
          ?.querySelector("[data-tile]")
          ?.getAttribute("data-tile"),
      [x, y],
    );

  const aimed = await under();

  expect(aimed).toBe(made[8]?.id);

  const arrived = page.locator('[data-tile^="new-"]');
  const had = await loadedTiles(page);

  // At the top, beside those, and in the middle of what is in view.
  await editPhotos(page, arrivalsBy(first, 1));
  await editPhotos(page, arrivalsBy(first, 12).slice(1));
  await editPhotos(page, arrivalsBy(fifth, 14).slice(12));
  await expect.poll(() => loadedTiles(page)).toBeGreaterThanOrEqual(had + 14);
  await drawnMonth(page);
  expect(await under()).toBe(aimed);
  await expect(arrived).toHaveCount(0);
  await page.mouse.click(x, y);
  expect(await allSelected(page)).toEqual([second.id, aimed]);
  await page.keyboard.press("Escape");
  await expect(arrived).toHaveCount(14);
});
