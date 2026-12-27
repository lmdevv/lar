import { unlessYielding } from "@lar-media/ui/lib/focus-policy";
import { useEffect } from "react";
import { toast } from "sonner";

import type { Tell } from "./change";
import { undoList } from "./undo";

/** How long a message that can be answered stays, so there is time to reach it. */
const ANSWER_MS = 10_000;

const undos = undoList();

/** Tells of changes with toasts. */
export const toasts: Tell = {
  start: (ids, onTaken) => {
    let message: number | string | undefined;

    const change = undos.add(ids, (over) => {
      if (message !== undefined) toast.dismiss(message);

      onTaken(over);
    });

    const say: ReturnType<Tell["start"]>["say"] = (words, takeBack, offered = true) => {
      const isOffered = change.settle(takeBack);

      if (!isOffered) {
        if (words !== null && takeBack === null) toast.success(words);

        return;
      }

      if (words === null) {
        setTimeout(change.forget, ANSWER_MS);

        return;
      }

      message = toast.success(words, {
        duration: ANSWER_MS,
        action: offered ? { label: "Undo", onClick: change.takeBack } : undefined,
        onAutoClose: change.forget,
        onDismiss: change.forget,
      });
    };

    return { turn: change.turn, say, again: change.again };
  },
  trouble: (words, again) => {
    toast.error(
      words,
      again === undefined
        ? {}
        : { duration: ANSWER_MS, action: { label: "Try again", onClick: again } },
    );
  },
};

/** Done once all that was asked of any photo by now is, what is being taken back too. */
export const allAsked = undos.settled;

const onKeyDown = (event: KeyboardEvent): void => {
  const isUndo =
    (event.ctrlKey || event.metaKey) &&
    !event.shiftKey &&
    !event.altKey &&
    event.key.toLowerCase() === "z";

  if (isUndo && !event.repeat && !undos.isEmpty()) unlessYielding(undos.takeLatest)(event);
};

/**
 * Ctrl+Z, or ⌘Z, takes back the change made last, for as long as a message offers that or would. The
 * open photo's dialog keeps Tab to itself, so this is the way to Undo from the keyboard there.
 */
export const useUndoKey = (): void => {
  useEffect(() => {
    document.addEventListener("keydown", onKeyDown);

    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);
};
