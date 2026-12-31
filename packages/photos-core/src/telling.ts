import type { Tell } from "./change";
import type { DescribeFailure } from "./failure";
import type { undoList } from "./undo";

/** How long a message that can be answered stays, so there is time to reach it. */
const ANSWER_MS = 10_000;

/** A button on a message. */
export interface Answer {
  readonly label: string;
  readonly onPress: () => void;
}

/** How a client shows its short messages, such as the web's toasts. */
export interface Messages {
  /**
   * Shows that something went well.
   *
   * @param stay - How long it stays, with which button if any, and who hears that it went, by
   *   itself or by the person's hand. Without it, it stays as long as any message.
   * @returns What takes the message away.
   */
  readonly success: (
    words: string,
    stay?: {
      readonly forMs: number;
      readonly answer: Answer | null;
      readonly onGone: () => void;
    },
  ) => () => void;
  /** Shows that something was not done; with `stay`, for that long and with a button. */
  readonly trouble: (
    words: string,
    stay?: { readonly forMs: number; readonly answer: Answer },
  ) => void;
  /** The client's line for any failure of a command. */
  readonly describe: DescribeFailure;
}

/** Tells of changes with a client's messages. Each offers Undo for as long as it is there. */
export const tellWith = (
  undos: ReturnType<typeof undoList>,
  { success, trouble, describe }: Messages,
): Tell => ({
  start: (ids, onTaken) => {
    let dismiss: (() => void) | undefined;

    const change = undos.add(ids, (over) => {
      dismiss?.();
      onTaken(over);
    });

    return {
      turn: change.turn,
      say: (words, takeBack, offered = true) => {
        const isOffered = change.settle(takeBack);

        if (!isOffered) {
          if (words !== null && takeBack === null) success(words);

          return;
        }

        if (words === null) {
          setTimeout(change.forget, ANSWER_MS);

          return;
        }

        dismiss = success(words, {
          forMs: ANSWER_MS,
          answer: offered ? { label: "Undo", onPress: change.takeBack } : null,
          onGone: change.forget,
        });
      },
      again: change.again,
    };
  },
  trouble: (words, again) => {
    if (again === undefined) trouble(words);
    else trouble(words, { forMs: ANSWER_MS, answer: { label: "Try again", onPress: again } });
  },
  describe,
});
