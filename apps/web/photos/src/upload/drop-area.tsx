import { cn } from "@lar-media/ui/lib/utils";
import { UploadIcon } from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";

import { useOnTimeline } from "@/shell/on-timeline";

import { isDropped } from "./pick";
import type { Dropped } from "./pick";

/**
 * Takes files and folders dropped anywhere on the page, over an open photo too, and covers the page
 * while they are held over it. Over another screen than the timeline it says that they go there. What
 * is dragged from the page itself is not taken.
 */
export function DropArea({
  onDrop,
}: {
  readonly onDrop: (dropped: ReadonlyArray<Dropped>) => void;
}) {
  const [isOver, setIsOver] = useState(false);
  const isTimeline = useOnTimeline();

  const take = useEffectEvent(({ items }: DataTransfer) => {
    const dropped = [...items].flatMap((item): ReadonlyArray<Dropped> => {
      const entry = item.webkitGetAsEntry();

      if (entry !== null && isDropped(entry)) return [entry];

      const file = item.getAsFile();

      return file === null ? [] : [file];
    });

    onDrop(dropped);
  });

  useEffect(() => {
    const leaving = new AbortController();
    const { signal } = leaving;
    let isOwn = false;
    /** What the files were last held over. The next thing hears of them before this one loses them. */
    let under: EventTarget | null = null;

    const holdsFiles = ({ dataTransfer }: DragEvent): boolean =>
      !isOwn && dataTransfer !== null && dataTransfer.types.includes("Files");

    const end = (): void => {
      isOwn = false;
      under = null;
      setIsOver(false);
    };

    const begin = (): void => {
      isOwn = true;
    };

    const enter = (event: DragEvent): void => {
      if (!holdsFiles(event)) return;

      under = event.target;
      setIsOver(true);
    };

    const leave = (event: DragEvent): void => {
      if (event.target === under) end();
    };

    // Without this the browser opens the file in place of the page.
    const allow = (event: DragEvent): void => {
      if (holdsFiles(event)) event.preventDefault();
    };

    const drop = (event: DragEvent): void => {
      if (holdsFiles(event) && event.dataTransfer !== null) {
        event.preventDefault();
        take(event.dataTransfer);
      }

      end();
    };

    window.addEventListener("dragstart", begin, { signal });
    window.addEventListener("dragend", end, { signal });
    window.addEventListener("dragenter", enter, { signal });
    window.addEventListener("dragleave", leave, { signal });
    window.addEventListener("dragover", allow, { signal });
    window.addEventListener("drop", drop, { signal });
    // The pointer is silent during a drag. When it moves, the drag is over, even if what was under it
    // left the page and nothing heard the end.
    window.addEventListener("pointermove", end, { signal });

    return () => leaving.abort();
  }, []);

  return isOver ? (
    <div
      aria-hidden
      data-slot="drop-area"
      className={cn(
        "pointer-events-none fixed inset-0 z-60 flex flex-col items-center justify-center gap-3 p-3 text-accent",
        isTimeline ? "bg-page/95" : "bg-page",
      )}
    >
      <div className="absolute inset-3 rounded-card border-2 border-dashed border-current" />
      <UploadIcon className="size-12" strokeWidth={1.5} />
      {isTimeline ? null : (
        <p className="text-lead/body font-semibold text-text">To your timeline</p>
      )}
    </div>
  ) : null;
}
