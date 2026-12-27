import type { Page } from "@playwright/test";
import { Schema } from "effect";

const Asked = Schema.fromJsonString(Schema.Struct({ requestId: Schema.Int }));

/** What the core answers to a change it can't make, with its reason. */
const refusalOf = (change: string, reason: string): string =>
  JSON.stringify({
    type: "MutationResponse",
    requestId: Schema.decodeSync(Asked)(change).requestId,
    success: false,
    result: reason,
    errorData: { code: "conflict", message: reason },
    logLines: [],
  });

/** One message that is kept waiting. */
interface Message {
  readonly send: () => void;
  /** Answers it in place of the core. An answer of the core can't be refused, and is sent on. */
  readonly refuse: (reason: string) => void;
}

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
  /** Refuses the changes that wait, for a reason. What comes after them is sent on at once. */
  readonly refuse: (reason: string) => void;
}

/** Stands between a page and the core. Call it before the page opens. */
export const holdSocket = async (page: Page): Promise<Held> => {
  let held: "answers" | "changes" | null = null;
  let from: string | null = null;
  let waiting: ReadonlyArray<Message> = [];

  const pass = (isHeld: boolean, message: Message): void => {
    if (isHeld) waiting = [...waiting, message];
    else message.send();
  };

  /** Holds nothing any more, and does something with each message that waited. */
  const end = (each: (message: Message) => void): void => {
    const waited = waiting;

    held = null;
    from = null;
    waiting = [];
    waited.forEach(each);
  };

  await page.routeWebSocket("**/sync", (route) => {
    const core = route.connectToServer();

    route.onMessage((message) =>
      pass(held === "changes" && message.toString().includes('"Mutation"'), {
        send: () => core.send(message),
        refuse: (reason) => route.send(refusalOf(message.toString(), reason)),
      }),
    );
    core.onMessage((message) => {
      if (from !== null && message.toString().includes(from)) held = "answers";

      const send = (): void => route.send(message);

      pass(held === "answers", { send, refuse: send });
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
    release: () => end(({ send }) => send()),
    refuse: (reason) => end(({ refuse }) => refuse(reason)),
  };
};
