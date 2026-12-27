import type { PlatformSdk } from "@lar-media/sdk/promise";
import { usePlatform } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import { Spinner } from "@lar-media/ui/components/spinner";
import { toastFailure } from "@lar-media/ui/lib/failure";
import { Trash2Icon } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { countText } from "@/library/count-text";

import { Question } from "./question";
import { allAsked } from "./toasts";
import { useOpening } from "./use-opening";

type Trash = Awaited<ReturnType<PlatformSdk["photos"]["trash"]["get"]>>;

/**
 * The way to delete everything in the trash for good, which asks first. The photos leave the screen
 * as the server deletes them.
 *
 * The question is about the photos that are there when it opens, once all that was asked before is
 * done, and only those are deleted, however late the answer gets to the server.
 */
export function EmptyTrash() {
  const { photos } = usePlatform();
  const [open, setOpen] = useState(false);
  /** What the person is asked about: the trash as it was then, or null until the server has said. */
  const [trash, setTrash] = useState<Trash | null>(null);
  const opening = useOpening(open);

  const ask = async (): Promise<void> => {
    const isStillOpen = opening();

    setTrash(null);
    setOpen(true);

    try {
      await allAsked();

      const now = await photos.trash.get({});

      if (isStillOpen()) setTrash(now);
    } catch (cause) {
      if (!isStillOpen()) return;

      setOpen(false);
      toastFailure(cause);
    }
  };

  const empty = async (asOf: number): Promise<void> => {
    const waiting = toast.loading("Waiting to empty the trash");

    try {
      const emptied = await photos.trash.empty({ confirm: true, asOf });

      toast.success(
        emptied.photos === 0
          ? "Those photos are gone already"
          : `Deleting ${countText(emptied.photos)}`,
        { id: waiting },
      );
    } catch (cause) {
      toast.dismiss(waiting);
      toastFailure(cause);
    }
  };

  const asOf = trash?.asOf ?? null;

  return (
    <div className="px-3 pt-2">
      <Button variant="subtle" size="sm" onClick={() => void ask()}>
        <Trash2Icon strokeWidth={1.75} aria-hidden />
        Empty trash
      </Button>
      <Question
        open={open}
        onOpenChange={setOpen}
        title="Empty the trash?"
        action="Empty trash"
        ready={asOf !== null}
        onConfirm={() => {
          if (asOf !== null) void empty(asOf);
        }}
      >
        {trash === null ? (
          <Spinner label="Looking what is in the trash" className="size-5" />
        ) : asOf === null ? (
          "The trash is empty already."
        ) : (
          `${countText(trash.photos)} will be deleted for good. This can't be undone.`
        )}
      </Question>
    </div>
  );
}
