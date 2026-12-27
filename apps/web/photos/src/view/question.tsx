import { Button } from "@lar-media/ui/components/button";
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogFooter,
} from "@lar-media/ui/components/dialog";
import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import type { ReactNode } from "react";

/** How long a question that opens by itself takes no answer, which outlasts a double click. */
const UNREAD_MS = 500;

/**
 * Keeps a question that opens by itself from an answer the person meant for something else. It takes
 * none at first, and Escape closes it alone: no dialog under it hears the key, nor does it hear one
 * that is held since before it opened.
 *
 * @returns Whether it takes an answer yet.
 */
const useLate = (late: boolean, open: boolean, close: () => void): boolean => {
  const [isRead, setRead] = useState(!late);

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== "Escape") return;

    event.preventDefault();
    event.stopPropagation();

    if (isRead && !event.repeat) close();
  });

  useEffect(() => {
    if (!late || !open) return undefined;

    const listen = (event: KeyboardEvent): void => onKeyDown(event);
    const timer = setTimeout(() => setRead(true), UNREAD_MS);

    window.addEventListener("keydown", listen, { capture: true });

    return () => {
      clearTimeout(timer);
      window.removeEventListener("keydown", listen, { capture: true });
    };
  }, [late, open]);

  return isRead;
};

/**
 * Asks before something that can't be taken back, or not by this person alone.
 *
 * @param children - What happens, in a sentence or two.
 * @param action - The word on the button that does it.
 * @param ready - Whether it can be done yet, as it can unless this says otherwise.
 * @param late - Whether it opens once, by itself, while the person may be typing or clicking. Then it
 *   has the focus itself and not one of its buttons, and a click beside it leaves it open.
 */
export function Question({
  open,
  onOpenChange,
  title,
  children,
  action,
  ready = true,
  late = false,
  onConfirm,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  readonly children: ReactNode;
  readonly action: string;
  readonly ready?: boolean;
  readonly late?: boolean;
  readonly onConfirm: () => void;
}) {
  const words = useId();
  const popup = useRef<HTMLDivElement>(null);
  const isRead = useLate(late, open, () => onOpenChange(false));

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next || isRead) onOpenChange(next);
      }}
      disablePointerDismissal={late}
    >
      <DialogContent
        ref={popup}
        initialFocus={late ? popup : undefined}
        title={title}
        aria-describedby={words}
        size="sm"
      >
        <DialogBody>
          <p id={words} aria-live="polite" className="text-body/body wrap-anywhere text-text-muted">
            {children}
          </p>
        </DialogBody>
        <DialogFooter>
          <DialogClose disabled={!isRead} render={<Button variant="ghost" size="dialog" />}>
            Cancel
          </DialogClose>
          <Button
            variant="destructive"
            size="dialog"
            disabled={!ready || !isRead}
            onClick={() => {
              // It still hears clicks while it fades out.
              if (!open) return;

              onOpenChange(false);
              onConfirm();
            }}
          >
            {action}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
