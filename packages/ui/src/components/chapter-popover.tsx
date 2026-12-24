import { Popover } from "@base-ui/react/popover";
import { keepsShortcutsProps, useKeyboardFocusReturn } from "@lar-media/ui/lib/focus-policy";
import { formatTimecode } from "@lar-media/ui/lib/timecode";
import { cn } from "@lar-media/ui/lib/utils";
import { useRef, useState } from "react";
import type { ReactElement, Ref } from "react";

import { KeyHint } from "./key-hint";
import type { KeyHintSpec } from "./key-hint";
import { SpriteThumbnail } from "./sprite-thumbnail";
import type { SpriteTile } from "./sprite-thumbnail";

/** One chapter in the list. */
export interface ChapterOption {
  readonly id: string;
  readonly title: string;
  /** Where the chapter starts, in seconds. */
  readonly startSeconds: number;
  /** A frame from the chapter's start, when the file has scrub thumbnails. */
  readonly thumbnail: SpriteTile | null;
}

/**
 * The chapter list: each chapter's frame (when there are thumbnails), title, and start time. The
 * chapter playing is marked; choosing one plays from its start.
 */
export function ChapterList({
  chapters,
  currentId,
  onSelect,
  className,
  currentRef,
}: {
  readonly chapters: ReadonlyArray<ChapterOption>;
  readonly currentId: string | null;
  readonly onSelect: (chapter: ChapterOption) => void;
  readonly className?: string;
  readonly currentRef?: Ref<HTMLButtonElement>;
}) {
  return (
    <div
      data-slot="chapter-list"
      className={cn(
        "flex w-90 flex-col gap-0.5 overflow-y-auto rounded-control border border-hairline bg-surface-raised p-3",
        className,
      )}
    >
      <span className="px-2 pt-2 pb-2.5 font-sans text-caption/caption font-medium tracking-caps text-text-muted uppercase">
        Chapters
      </span>
      {chapters.map((chapter) => {
        const current = chapter.id === currentId;

        return (
          <button
            key={chapter.id}
            ref={current ? currentRef : undefined}
            type="button"
            aria-current={current || undefined}
            onClick={() => onSelect(chapter)}
            className="flex cursor-pointer items-center gap-3 rounded-bar p-2 text-left font-sans text-body/label text-text-muted transition-colors hover:bg-text/8 hover:text-text aria-current:font-semibold aria-current:text-text"
          >
            {chapter.thumbnail === null ? null : (
              <SpriteThumbnail tile={chapter.thumbnail} className="w-24 shrink-0" />
            )}
            <span className="flex min-w-0 grow flex-col gap-0.5">
              <span className="truncate">{chapter.title}</span>
              <span className="font-mono text-caption/caption text-text-muted">
                {formatTimecode(chapter.startSeconds)}
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * The {@link ChapterList} in a popover above the player's chapters button. Choosing a chapter
 * closes it.
 *
 * @param trigger - The button that opens it.
 * @param container - Where it renders; pass the full-screen element so it stays visible there.
 * @param hint - Optional shortcut tooltip shown on the trigger while the popover is closed.
 */
export function ChapterPopover({
  trigger,
  container,
  open,
  onOpenChange,
  hint,
  chapters,
  currentId,
  onSelect,
}: {
  readonly trigger: ReactElement;
  readonly container?: HTMLElement | null | undefined;
  readonly open?: boolean | undefined;
  readonly onOpenChange?: ((open: boolean) => void) | undefined;
  readonly hint?: KeyHintSpec | undefined;
  readonly chapters: ReadonlyArray<ChapterOption>;
  readonly currentId: string | null;
  readonly onSelect: (chapter: ChapterOption) => void;
}) {
  const [internalOpen, setInternalOpen] = useState(false);
  const isOpen = open ?? internalOpen;
  const current = useRef<HTMLButtonElement>(null);

  const focusReturn = useKeyboardFocusReturn();
  const popoverTrigger = <Popover.Trigger render={trigger} />;

  const changeOpen = (next: boolean): void => {
    if (open === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };

  return (
    <Popover.Root
      open={isOpen}
      onOpenChange={changeOpen}
      onOpenChangeComplete={(opened) => {
        if (opened) current.current?.scrollIntoView({ block: "nearest" });
      }}
    >
      {hint === undefined ? (
        popoverTrigger
      ) : (
        <KeyHint {...hint} container={container} disabled={isOpen}>
          {popoverTrigger}
        </KeyHint>
      )}
      <Popover.Portal container={container}>
        <Popover.Positioner
          side="top"
          align="end"
          sideOffset={76}
          alignOffset={-32}
          collisionPadding={16}
          collisionAvoidance={{ side: "none", align: "shift" }}
          className="z-50"
        >
          <Popover.Popup
            {...keepsShortcutsProps}
            {...focusReturn}
            aria-label="Chapters"
            initialFocus={(method) => (method === "keyboard" ? (current.current ?? true) : false)}
            className="origin-(--transform-origin) shadow-overlay transition-[opacity,scale] data-ending-style:scale-95 data-ending-style:opacity-0 data-starting-style:scale-95 data-starting-style:opacity-0"
          >
            <ChapterList
              chapters={chapters}
              currentId={currentId}
              currentRef={current}
              className="max-h-[min(calc(var(--available-height)-env(safe-area-inset-top)),var(--spacing-chapter-list))] max-w-(--available-width)"
              onSelect={(chapter) => {
                changeOpen(false);
                onSelect(chapter);
              }}
            />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
