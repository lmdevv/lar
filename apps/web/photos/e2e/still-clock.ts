import { expect } from "@playwright/test";
import type { Page } from "@playwright/test";

/** What a test can do while a page's time stands still. */
interface Still {
  /** Lets some milliseconds pass on the page. */
  readonly pass: (ms: number) => Promise<void>;
  /**
   * Waits in real time until something is so, for what a server or the browser has a part in. The
   * page's own timers are due on the way, for which no more than some fifty milliseconds pass there.
   */
  readonly until: (isSo: () => Promise<boolean>) => Promise<void>;
}

/**
 * Lets a test hold a page's time still, so what it does there comes as close together as it says,
 * however slow the machine is. Call it before the page opens.
 *
 * The page's timers, its frames, and the times of its events stand still. What the browser draws by
 * itself, as a CSS transition, goes on.
 *
 * @returns Does something while the page's time stands still, but for what it lets pass.
 */
export const stillClock = async (
  page: Page,
): Promise<(act: (still: Still) => Promise<void>) => Promise<void>> => {
  await page.clock.install();

  const pass = (ms: number): Promise<void> => page.clock.runFor(ms);

  const until = async (isSo: () => Promise<boolean>): Promise<void> => {
    const look = async (): Promise<boolean> => {
      await pass(1);

      return isSo();
    };

    await expect.poll(look, { intervals: [100] }).toBe(true);
  };

  return async (act) => {
    // A clock stops only ahead of its time. One that was too late stands still from then on, so the
    // next try is in time.
    await expect(async () => {
      const now = await page.evaluate(() => Date.now());

      await page.clock.pauseAt(now + 1000);
    }).toPass();

    await act({ pass, until });
    await page.clock.resume();
  };
};
