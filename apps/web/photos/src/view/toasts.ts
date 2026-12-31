import { tellWith } from "@lar-media/photos-core/telling";
import type { Answer } from "@lar-media/photos-core/telling";
import { undoList } from "@lar-media/photos-core/undo";
import { describeFailure } from "@lar-media/ui/lib/failure";
import { unlessYielding } from "@lar-media/ui/lib/focus-policy";
import { useEffect } from "react";
import { toast } from "sonner";

const undos = undoList();

const actionOf = (answer: Answer | null) =>
  answer === null ? undefined : { label: answer.label, onClick: answer.onPress };

/** Tells of changes with toasts. */
export const toasts = tellWith(undos, {
  success: (words, stay) => {
    const message =
      stay === undefined
        ? toast.success(words)
        : toast.success(words, {
            duration: stay.forMs,
            action: actionOf(stay.answer),
            onAutoClose: stay.onGone,
            onDismiss: stay.onGone,
          });

    return () => void toast.dismiss(message);
  },
  trouble: (words, stay) => {
    toast.error(
      words,
      stay === undefined ? {} : { duration: stay.forMs, action: actionOf(stay.answer) },
    );
  },
  describe: describeFailure,
});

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
