import { expect } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

import { photos } from "./harness";
import { signIn } from "./people";
import type { Person } from "./people";

/** Whether every picture on the page has arrived. */
export const allDrawn = (page: Page): Promise<boolean> =>
  page.evaluate(() => {
    const images = [...document.querySelectorAll<HTMLImageElement>("[data-tile] img")];

    return images.length > 0 && images.every((image) => image.complete && image.naturalWidth > 0);
  });

/** Signs someone in and opens their timeline, once its pictures are drawn. */
export const openPhotos = async (page: Page, person: Person, count: number): Promise<void> => {
  await signIn(page, person);
  await page.goto("/photos/");
  await expect(photos(page)).toHaveCount(count);
  await expect.poll(() => allDrawn(page)).toBe(true);
};

/** The screen of the open photo. */
export const viewer = (page: Page): Locator => page.getByRole("dialog", { name: "Open photo" });

/** What the viewer tells a screen reader of the open photo. */
export const said = (page: Page): Locator => viewer(page).locator('p[role="status"]');

/** The open photo's large picture, once it is drawn. */
export const largeDrawn = (page: Page): Promise<boolean> =>
  viewer(page).evaluate((dialog) =>
    [
      ...dialog.querySelectorAll<HTMLImageElement>(
        '[aria-hidden="false"] > [data-slot="photo"] img',
      ),
    ].some(({ src, naturalWidth }) => src.includes("/preview/") && naturalWidth > 0),
  );

/** The id of the photo drawn in the middle of the screen, whichever the viewer says is open. */
export const middle = (page: Page): Promise<string | undefined> =>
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

/** Loads the page of an open photo again, and waits until the server has sent its large picture. */
export const reloadOpen = async (page: Page, id: string): Promise<void> => {
  const sent = page.waitForResponse(
    (response) =>
      response.url().includes(`/photos/image/${id}/`) && response.url().includes("/preview/"),
    { timeout: 0 },
  );

  await page.reload();
  await sent;
  await isOpen(page, id);
};

/** Waits until a photo is open and in the middle, with its large picture. */
export const isOpen = async (page: Page, id: string): Promise<void> => {
  await expect(page).toHaveURL(new RegExp(`[?&]photo=${id}$`, "u"));
  await expect.poll(() => middle(page)).toBe(id);
  await expect.poll(() => largeDrawn(page)).toBe(true);
};
