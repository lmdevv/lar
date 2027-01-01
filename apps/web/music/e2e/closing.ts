import type { Page } from "@playwright/test";

/** Closes the page as its tab's close button does, and answers whether it asked before closing. */
export const closeTab = async (page: Page): Promise<boolean> => {
  let asked = false;

  page.on("dialog", (dialog) => {
    asked = true;
    void dialog.accept();
  });

  const closed = page.waitForEvent("close");

  await page.close({ runBeforeUnload: true });
  await closed;

  return asked;
};

/**
 * Starts closing the page, which has to ask, and stays on it. Answers what kind of dialog asked:
 * `beforeunload` for the browser's own question.
 */
export const stayWhenAsked = async (page: Page): Promise<string> => {
  const question = page.waitForEvent("dialog");

  await page.close({ runBeforeUnload: true });

  const dialog = await question;

  await dialog.dismiss();

  return dialog.type();
};
