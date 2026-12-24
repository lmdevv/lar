import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { Popover } from "@base-ui/react/popover";
import { keepsShortcutsProps, useKeyboardFocusReturn } from "@lar-media/ui/lib/focus-policy";
import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import { cn } from "@lar-media/ui/lib/utils";
import { CheckIcon } from "lucide-react";
import { Fragment, useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import type { ReactElement, ReactNode } from "react";

import { Dialog, DialogContent } from "./dialog";
import { KeyHint } from "./key-hint";
import type { KeyHintSpec } from "./key-hint";

/** One choice in a column, such as an audio track or a version of the film. */
export type TrackOption = {
  readonly id: string;
  readonly label: string;
  /** A muted line under the label, such as a version's `4K · HDR10 · HEVC`. */
  readonly detail?: string | undefined;
};

type OptionSpan = { readonly top: number; readonly bottom: number };

function spanOf(list: HTMLElement, option: HTMLElement): OptionSpan {
  // Offsets, unlike client rects, ignore the popup's opening scale.
  const { scrollPaddingTop, scrollPaddingBottom } = getComputedStyle(list);
  const above = Number.parseFloat(scrollPaddingTop) || 0;
  const below = Number.parseFloat(scrollPaddingBottom) || 0;

  return {
    top: option.offsetTop - above,
    bottom: option.offsetTop + option.offsetHeight + below,
  };
}

function checkedSpan(list: HTMLElement): OptionSpan | null {
  const checked = list.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]');

  return checked === null ? null : spanOf(list, checked);
}

function shows(list: HTMLElement, span: OptionSpan, height: number): boolean {
  return span.top >= list.scrollTop && span.bottom <= list.scrollTop + height;
}

function reveal(list: HTMLElement, span: OptionSpan): void {
  if (span.top < list.scrollTop) list.scrollTop = span.top;
  else if (span.bottom > list.scrollTop + list.clientHeight) {
    list.scrollTop = span.bottom - list.clientHeight;
  }
}

function keepCheckedInView(list: HTMLElement | null): (() => void) | undefined {
  if (list === null) return undefined;

  let height: number | undefined;

  const observer = new ResizeObserver(() => {
    const span = checkedSpan(list);

    if (span !== null && (height === undefined || shows(list, span, height))) reveal(list, span);

    height = list.clientHeight;
  });

  observer.observe(list);

  return () => observer.disconnect();
}

function TrackColumn({
  label,
  headingAction,
  options,
  value,
  onValueChange,
  footer,
  stacked = false,
}: {
  readonly stacked?: boolean;
  readonly label: string;
  readonly options: ReadonlyArray<TrackOption>;
  readonly value: string;
  readonly onValueChange: (id: string) => void;
  readonly headingAction?: ReactElement | undefined;
  readonly footer?: ReactElement | undefined;
}) {
  const labelId = useId();

  const list = useRef<HTMLElement | null>(null);

  const attachList = useCallback((element: HTMLElement | null) => {
    list.current = element;

    const release = keepCheckedInView(element);

    return () => {
      release?.();
      list.current = null;
    };
  }, []);

  const checkedAt = options.findIndex((option) => option.id === value);

  useLayoutEffect(() => {
    const option = list.current?.querySelectorAll<HTMLElement>('[role="radio"]')[checkedAt];

    if (list.current !== null && option !== undefined) {
      reveal(list.current, spanOf(list.current, option));
    }
  }, [checkedAt]);

  return (
    <div
      className={cn("flex flex-col gap-0.5 pt-5", stacked ? "shrink-0" : "min-h-0 min-w-50 flex-1")}
    >
      <div className="relative flex shrink-0 items-center pb-1.5">
        <span
          id={labelId}
          className="flex-1 px-5 font-sans text-caption/caption font-medium tracking-caps text-text-muted uppercase"
        >
          {label}
        </span>
        {headingAction === undefined ? null : (
          <div className="absolute right-2">{headingAction}</div>
        )}
      </div>
      <RadioGroup
        ref={attachList}
        aria-labelledby={labelId}
        value={value}
        onValueChange={(next) => onValueChange(next)}
        className={cn(
          "relative flex min-h-0 scroll-py-1 flex-col gap-0.5 overflow-y-auto overscroll-y-contain px-5 pt-1",
          stacked && "overflow-y-visible",
          footer === undefined ? "pb-5" : "pb-3",
        )}
      >
        {options.map((option) => (
          <Radio.Root
            key={option.id}
            value={option.id}
            className="group/track flex min-h-10 shrink-0 cursor-pointer items-center gap-2.5 rounded-bar py-1.5 text-left font-sans text-body/label text-text-muted transition-colors hover:text-text data-checked:font-semibold data-checked:text-text"
          >
            <span
              className={cn(
                "flex size-4 shrink-0 items-center justify-center",
                option.detail !== undefined && "self-start pt-0.5",
              )}
            >
              <Radio.Indicator>
                <CheckIcon className="size-4 text-accent" strokeWidth={2.5} aria-hidden />
              </Radio.Indicator>
            </span>
            {option.detail === undefined ? (
              <span className="min-w-0 wrap-break-word">{option.label}</span>
            ) : (
              <span className="flex min-w-0 flex-col gap-0.5 wrap-break-word">
                {option.label}
                <span className="text-caption/caption font-regular text-text-muted">
                  {option.detail}
                </span>
              </span>
            )}
          </Radio.Root>
        ))}
      </RadioGroup>
      {footer}
    </div>
  );
}

/** One column of choices, such as the audio tracks, the subtitles, or the stream quality. */
export type TrackChoice = {
  /** Stable key, such as `audio`. */
  readonly id: string;
  readonly label: string;
  readonly options: ReadonlyArray<TrackOption>;
  readonly value: string;
  readonly onValueChange: (id: string) => void;
  /** An action beside the heading, such as finding more subtitle tracks. */
  readonly headingAction?: ReactElement | undefined;
  /** What sits under the options, outside their scrolling, such as the subtitle delay. */
  readonly footer?: ReactElement | undefined;
};

/** The columns of choices, left to right. */
export type TrackSelection = {
  readonly choices: ReadonlyArray<TrackChoice>;
};

const PANEL_WIDTHS = ["w-60", "w-60", "w-115", "w-170", "w-225"] as const;

/**
 * The player's chooser: one column per choice (the version when a title has several, audio,
 * subtitles, and quality in the player), with an optional full-width footer pinned beneath them.
 * Each column is a radio group: arrow keys move the choice, Tab moves between columns. Given a
 * `max-h-*`, each column's options scroll under its heading while the footer stays visible; given a
 * `max-w-*`, the columns scroll sideways.
 */
export function TrackPanel({
  className,
  choices,
  footer,
}: TrackSelection & {
  readonly className?: string;
  /** Full-width controls pinned beneath the track columns, outside their scrolling. */
  readonly footer?: ReactNode | undefined;
}) {
  const hasFooter = footer !== undefined && footer !== null && footer !== false;

  return (
    <div
      data-slot="track-panel"
      className={cn(
        "flex flex-col overflow-hidden rounded-control border border-hairline bg-surface-raised",
        PANEL_WIDTHS[Math.min(choices.length, PANEL_WIDTHS.length - 1)],
        className,
      )}
    >
      <div className="flex min-h-0 flex-1 overflow-x-auto overscroll-x-contain">
        {choices.map((choice, index) => (
          <Fragment key={choice.id}>
            {index > 0 ? <div aria-hidden className="w-px shrink-0 bg-hairline" /> : null}
            <TrackColumn
              label={choice.label}
              headingAction={choice.headingAction}
              options={choice.options}
              value={choice.value}
              onValueChange={choice.onValueChange}
              footer={choice.footer}
            />
          </Fragment>
        ))}
      </div>
      {hasFooter ? (
        <div
          data-slot="track-panel-footer"
          className="shrink-0 border-t border-hairline bg-surface/40 px-5 py-3"
        >
          {footer}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The {@link TrackPanel} in a popover above the player's tracks button. Focus moves into the panel
 * when it opens and returns to the button when it closes; Escape closes it.
 *
 * @param trigger - The button that opens it, such as a `PlayerButton` with the captions glyph.
 * @param container - Where it renders; pass the full-screen element so it stays visible there.
 * @param hint - Optional shortcut tooltip shown on the trigger while the popover is closed.
 */
export function TrackPopover({
  sheet = false,
  trigger,
  container,
  open,
  onOpenChange,
  hint,
  detail,
  footer,
  onClose,
  label,
  choices,
}: TrackSelection & {
  /** Stack the groups in a single scrolling sheet on small screens. */
  readonly sheet?: boolean;
  /** A choice's detail view replaces the track columns until the viewer goes back. */
  readonly detail?: ReactElement | null;
  /** Full-width controls pinned beneath the track columns when `detail` is not active. */
  readonly footer?: ReactNode | undefined;
  readonly onClose?: () => void;
  /** The popover's accessible name, matching its trigger's, such as `Audio and subtitles`. */
  readonly label: string;
  readonly trigger: ReactElement;
  /** Where the popover renders, such as the player while it is full screen; the body otherwise. */
  readonly container?: HTMLElement | null | undefined;
  readonly open?: boolean | undefined;
  readonly onOpenChange?: ((open: boolean) => void) | undefined;
  readonly hint?: KeyHintSpec | undefined;
}) {
  const [internalOpen, setInternalOpen] = useState(false);
  const isOpen = open ?? internalOpen;
  const focusReturn = useKeyboardFocusReturn();
  const popoverTrigger = <Popover.Trigger render={trigger} />;
  const hasFooter = footer !== undefined && footer !== null && footer !== false;

  const changeOpen = (next: boolean): void => {
    if (open === undefined) setInternalOpen(next);
    onOpenChange?.(next);

    if (!next) onClose?.();
  };

  if (sheet) {
    return (
      <Dialog open={isOpen} onOpenChange={changeOpen}>
        <DialogPrimitive.Trigger render={trigger} />
        <DialogContent
          {...keepsShortcutsProps}
          container={container ?? undefined}
          title={label}
          className="top-auto bottom-0 max-h-[92dvh] w-full max-w-lg -translate-y-0 rounded-b-none bg-surface-raised pb-[env(safe-area-inset-bottom)]"
        >
          <div className="min-h-0 flex-1 divide-y divide-hairline overflow-y-auto overscroll-contain">
            {detail ?? choices.map((choice) => <TrackColumn key={choice.id} {...choice} stacked />)}
          </div>
          {(detail === undefined || detail === null) && hasFooter ? (
            <div
              data-slot="track-panel-footer"
              className="shrink-0 border-t border-hairline px-5 py-4"
            >
              {footer}
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Popover.Root open={isOpen} onOpenChange={changeOpen}>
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
            aria-label={label}
            className="origin-(--transform-origin) shadow-overlay transition-[opacity,scale] data-ending-style:scale-95 data-ending-style:opacity-0 data-starting-style:scale-95 data-starting-style:opacity-0"
          >
            {detail ?? (
              <TrackPanel
                choices={choices}
                footer={footer}
                className="max-h-[min(var(--available-height),var(--spacing-track-panel))] max-w-(--available-width)"
              />
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
