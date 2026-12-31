import type { Edit } from "@lar-media/photos-core/testing/edits";
import { expect } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

/** The top bar's height, which the timeline starts under. */
const BAR = 56;

/** Opens the timeline over generated photos and waits for the first ones. */
export const openHarness = async (
  page: Page,
  options: { readonly count?: number; readonly months?: number; readonly delay?: number } = {},
): Promise<void> => {
  const search = new URLSearchParams();

  for (const [name, value] of Object.entries(options)) search.set(name, String(value));

  await page.goto(`/photos/harness?${search.toString()}`);
  // The development server's first page waits for it to bundle the app's packages.
  await expect(page.locator("[data-tile]").first()).toBeVisible({ timeout: 30_000 });
};

/** Every photo's button that is in the page. */
export const photos = (page: Page): Locator => page.locator("[data-tile]");

/** The date scrubber. */
export const scrubber = (page: Page): Locator => page.getByRole("slider", { name: "Date" });

/** The id of a photo. */
export const idOf = async (photo: Locator): Promise<string> =>
  (await photo.getAttribute("data-tile")) ?? "";

/** The ids of the selected photos that are in the page. */
export const selectedIds = (page: Page): Promise<ReadonlyArray<string>> =>
  page
    .locator("[role=gridcell][aria-selected=true] [data-tile]")
    .evaluateAll((tiles) => tiles.map((tile) => tile.getAttribute("data-tile") ?? ""));

/** The ids of all the selected photos, in the page or not. */
export const allSelected = (page: Page): Promise<ReadonlyArray<string>> =>
  page.evaluate(() => window.timelineHarness?.selected() ?? []);

/** How many tiles the harness has loaded. */
export const loadedTiles = (page: Page): Promise<number> =>
  page.evaluate(() => window.timelineHarness?.loaded() ?? 0);

/** Changes the collection as other devices would, all in one update. */
export const editPhotos = (page: Page, edits: ReadonlyArray<Edit>): Promise<void> =>
  page.evaluate((all) => window.timelineHarness?.edit(all), edits);

/** One generated photo, as it was made. */
export interface MadePhoto {
  readonly month: string;
  readonly id: string;
  readonly takenAt: number;
}

/** The photos of the newest `count` months of the collection, as it was made, in order. */
export const madePhotos = (page: Page, count: number): Promise<ReadonlyArray<MadePhoto>> =>
  page.evaluate((months) => {
    const library = window.timelineHarness?.library;

    return (library?.months.slice(0, months) ?? []).flatMap(({ month }) =>
      (library?.page(month, 0, Number.POSITIVE_INFINITY) ?? []).map(({ id, takenAt }) => ({
        month,
        id,
        takenAt,
      })),
    );
  }, count);

/** `count` edits that each add a photo just newer than `beside`. */
export const arrivalsBy = (beside: MadePhoto, count: number): ReadonlyArray<Edit> =>
  Array.from({ length: count }, (_, index) => ({
    kind: "add",
    tile: {
      id: `new-${index}`,
      takenAt: beside.takenAt + 1 + index,
      tie: `new-${index}`,
      inVault: true,
      lent: false,
      goesAt: null,
      kind: "photo",
      width: 4,
      height: 3,
      durationMs: null,
      live: false,
      blur: null,
      favorite: false,
      state: "processing",
      thumb: null,
      preview: null,
    },
  }));

/** How far down the window a photo is; null when it is not in the page. */
export const topOf = (page: Page, id: string): Promise<number | null> =>
  page
    .locator(`[data-tile="${id}"]`)
    .evaluateAll(([tile]) => tile?.getBoundingClientRect().top ?? null);

/** The ids of the photos in the window, any part of them. */
export const idsInView = (page: Page): Promise<ReadonlyArray<string>> =>
  page.evaluate(
    (bar) =>
      [...document.querySelectorAll("[data-tile]")].flatMap((tile) => {
        const { top, bottom } = tile.getBoundingClientRect();

        return bottom > bar && top < window.innerHeight
          ? [tile.getAttribute("data-tile") ?? ""]
          : [];
      }),
    BAR,
  );

/** The first photo wholly below the bar: its id, and how far down the window it is. */
export const firstInView = (page: Page): Promise<{ readonly id: string; readonly top: number }> =>
  page.evaluate((bar) => {
    for (const tile of document.querySelectorAll("[data-tile]")) {
      const { top } = tile.getBoundingClientRect();

      if (top >= bar && top < window.innerHeight) {
        return { id: tile.getAttribute("data-tile") ?? "", top };
      }
    }

    return { id: "", top: Number.NaN };
  }, BAR);

/** Whether the window shows photos and no stretch still waiting for them. */
export const viewIsDrawn = (page: Page): Promise<boolean> =>
  page.evaluate((bar) => {
    const seen = (element: Element): boolean => {
      const { top, bottom } = element.getBoundingClientRect();

      return bottom > bar && top < window.innerHeight;
    };

    return (
      [...document.querySelectorAll("[data-tile]")].some((tile) => seen(tile)) &&
      ![...document.querySelectorAll("[data-slot=waiting-photos]")].some((wait) => seen(wait))
    );
  }, BAR);

/** The month the scrubber names once the page has drawn the last scroll. */
export const drawnMonth = async (page: Page): Promise<string> => {
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0)));
      }),
  );

  return (await scrubber(page).getAttribute("aria-valuetext")) ?? "";
};

/** Waits for a wheel or touch scroll to run out: the browser moves the page on for a while after. */
export const scrollEnded = (page: Page): Promise<void> =>
  page.evaluate(
    () =>
      new Promise((resolve) => {
        let last = window.scrollY;
        let still = 0;

        const look = (): void => {
          still = window.scrollY === last ? still + 1 : 0;
          last = window.scrollY;

          if (still > 10) resolve();
          else requestAnimationFrame(look);
        };

        requestAnimationFrame(look);
      }),
  );

/** Does `step` for each number from 1 to `times`, one after the other. */
export const inTurn = async (
  times: number,
  step: (number: number) => Promise<void>,
  from = 1,
): Promise<void> => {
  if (from > times) return;

  await step(from);
  await inTurn(times, step, from + 1);
};
