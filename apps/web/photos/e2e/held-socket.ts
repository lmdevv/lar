import type { Page } from "@playwright/test";

/** What is kept waiting between a page and the core. */
interface Held {
  /** Keeps the page's changes, or what the core tells the page, waiting from now on. */
  readonly hold: (what: "answers" | "changes") => void;
  /** Keeps what the core tells the page waiting from the first message with `text` in it on. */
  readonly holdFrom: (text: string) => void;
  /** How many messages wait. */
  readonly waiting: () => number;
  /** Sends on all that waits, in order, and what comes after it at once. */
  readonly release: () => void;
}

/** Stands between a page and the core. Call it before the page opens. */
export const holdSocket = async (page: Page): Promise<Held> => {
  let held: "answers" | "changes" | null = null;
  let from: string | null = null;
  let waiting: Array<() => void> = [];

  const pass = (isHeld: boolean, send: () => void): void => {
    if (isHeld) waiting.push(send);
    else send();
  };

  await page.routeWebSocket("**/sync", (route) => {
    const core = route.connectToServer();

    route.onMessage((message) =>
      pass(held === "changes" && message.toString().includes('"Mutation"'), () =>
        core.send(message),
      ),
    );
    core.onMessage((message) => {
      if (from !== null && message.toString().includes(from)) held = "answers";

      pass(held === "answers", () => route.send(message));
    });
  });

  return {
    hold: (what) => {
      held = what;
    },
    holdFrom: (text) => {
      from = text;
    },
    waiting: () => waiting.length,
    release: () => {
      held = null;
      from = null;

      for (const send of waiting) send();

      waiting = [];
    },
  };
};
