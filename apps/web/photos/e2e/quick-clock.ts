import { expect } from "@playwright/test";
import type { Page, Request, WebSocketRoute } from "@playwright/test";

import { inTurn } from "./harness";

/** How far the clock runs before the page's requests are waited for. */
const STEP_SECONDS = 10;

/** How long the page asks for nothing, in real time, once it has done what a step has it do. */
const QUIET_MS = 40;

/** How long the real server may take to answer what a step has the page ask, on a slow machine. */
const ANSWERED_WITHIN_MS = 30_000;

/** How many steps something may take to be so, which is far more than anything needs. */
const MOST_STEPS = 120;

/** A page's clock, and its line to the core. */
export interface QuickClock {
  /** Lets some seconds pass on the page. */
  readonly pass: (seconds: number) => Promise<void>;
  /** Lets time pass on the page until something is so, however long that takes there. */
  readonly passUntil: (isSo: () => boolean | Promise<boolean>) => Promise<void>;
  /** Cuts the page's line to the core, which it takes up again once some seconds have passed. */
  readonly cutOff: () => Promise<void>;
}

/**
 * Has a page's clock run as fast as a test asks. Call it before the page opens.
 *
 * The page would take the core for gone after a minute without a word, and the core speaks by its
 * own clock, so the core's ping comes along with each step. Each step ends once every request has
 * its answer, or the page's clock would run on while the real server is at work. Those of a page that
 * was left count no more.
 *
 * @param hangs - The addresses the test has no answer come from.
 */
export const quickClock = async (
  page: Page,
  hangs: (address: string) => boolean = () => false,
): Promise<QuickClock> => {
  const sockets = new Set<WebSocketRoute>();
  const asked = new Set<Request>();
  let lastAt = 0;

  const note = (request: Request, isAsked: boolean): void => {
    lastAt = performance.now();

    if (isAsked && !hangs(request.url())) asked.add(request);
    else asked.delete(request);
  };

  page.on("request", (request) => note(request, true));
  page.on("requestfinished", (request) => note(request, false));
  page.on("requestfailed", (request) => note(request, false));

  /** The request of a page that is about to take the place of this one. */
  let arriving: Request | undefined;

  page.on("response", (response) => {
    const request = response.request();

    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) arriving = request;
  });

  // Nobody hears how the pictures and styles end that a page was still loading when it was left.
  page.on("framenavigated", (frame) => {
    if (frame !== page.mainFrame() || arriving === undefined) return;

    for (const request of asked) if (request !== arriving) asked.delete(request);

    arriving = undefined;
  });

  await page.clock.install();
  await page.routeWebSocket("**/sync", (route) => {
    route.connectToServer();
    sockets.add(route);
  });

  const pass = (seconds: number): Promise<void> =>
    inTurn(Math.ceil(seconds / STEP_SECONDS), async () => {
      for (const socket of sockets) socket.send(JSON.stringify({ type: "Ping" }));

      await page.clock.runFor(STEP_SECONDS * 1000);
      lastAt = performance.now();
      await expect
        .poll(() => asked.size === 0 && performance.now() - lastAt > QUIET_MS, {
          message: "every request is answered",
          intervals: [QUIET_MS],
          timeout: ANSWERED_WITHIN_MS,
        })
        .toBe(true);
    });

  const passUntil = async (isSo: () => boolean | Promise<boolean>): Promise<void> => {
    const goOn = async (left: number): Promise<void> => {
      if (await isSo()) return;

      expect(left, "it is so by now").toBeGreaterThan(0);
      await pass(STEP_SECONDS);
      await goOn(left - 1);
    };

    await goOn(MOST_STEPS);
  };

  const cutOff = async (): Promise<void> => {
    const open = [...sockets];

    sockets.clear();
    await Promise.all(open.map((socket) => socket.close()));
  };

  return { pass, passUntil, cutOff };
};
