import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { Popover } from "@base-ui/react/popover";
import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import { keepsShortcutsProps, useKeyboardFocusReturn } from "@lar-media/ui/lib/focus-policy";
import { cn } from "@lar-media/ui/lib/utils";
import { CheckIcon, XIcon } from "lucide-react";
import { Fragment, useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, ReactElement, ReactNode } from "react";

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
  options,
  value,
  onValueChange,
  tabbed = false,
}: {
  readonly tabbed?: boolean;
  readonly label: string;
  readonly options: ReadonlyArray<TrackOption>;
  readonly value: string;
  readonly onValueChange: (id: string) => void;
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
      className={cn(
        "flex flex-col gap-0.5",
        tabbed ? "min-h-0 flex-1" : "min-h-0 min-w-50 flex-1 pt-5",
      )}
    >
      {tabbed ? null : (
        <span
          id={labelId}
          data-slot="track-column-heading"
          className="shrink-0 px-5 pb-1.5 font-sans text-caption/caption font-medium tracking-caps text-text-muted uppercase"
        >
          {label}
        </span>
      )}
      <RadioGroup
        ref={attachList}
        aria-labelledby={tabbed ? undefined : labelId}
        aria-label={tabbed ? label : undefined}
        value={value}
        onValueChange={(next) => onValueChange(next)}
        className={cn(
          "relative flex min-h-0 scroll-py-1 flex-col gap-0.5 overflow-y-auto overscroll-y-contain",
          tabbed ? "px-2.5 py-2" : "px-5 pt-1 pb-5",
        )}
      >
        {options.map((option) => (
          <Radio.Root
            key={option.id}
            value={option.id}
            className={cn(
              "group/track flex min-h-10 shrink-0 cursor-pointer items-center gap-2.5 text-left font-sans text-body/label text-text-muted transition-colors hover:text-text data-checked:font-semibold data-checked:text-text",
              tabbed
                ? "rounded-control px-2.5 py-2 hover:bg-text/5 data-checked:bg-text/7"
                : "rounded-bar py-1.5",
            )}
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
              options={choice.options}
              value={choice.value}
              onValueChange={choice.onValueChange}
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
 * The mobile Header Underline tabbed tracks panel: pure typography tabs sitting flush on the
 * bottom hairline divider with a crimson active underline, a single full-width scrollable radio
 * group for the active tab, and an optional pinned footer scoped to `footerTab`.
 */
export function TrackSheetPanel({
  label,
  choices,
  activeTabId,
  onSelectTab,
  footer,
  footerTab,
  closeButton,
  drawer = false,
}: TrackSelection & {
  readonly label: string;
  readonly activeTabId: string;
  readonly onSelectTab: (id: string) => void;
  readonly footer?: ReactNode | undefined;
  readonly footerTab?: string | undefined;
  readonly closeButton?: ReactNode | undefined;
  readonly drawer?: boolean | undefined;
}) {
  const tabsId = useId();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const activeChoice = choices.find((choice) => choice.id === activeTabId) ?? choices[0];
  const hasFooter = footer !== undefined && footer !== null && footer !== false;
  const showFooter = hasFooter && (footerTab === undefined || activeChoice?.id === footerTab);

  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (choices.length <= 1) return;

    const currentIndex = Math.max(
      0,
      choices.findIndex((choice) => choice.id === activeChoice?.id),
    );

    let nextIndex: number | null = null;

    if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % choices.length;
    else if (event.key === "ArrowLeft")
      nextIndex = (currentIndex - 1 + choices.length) % choices.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = choices.length - 1;

    if (nextIndex === null) return;

    event.preventDefault();
    event.stopPropagation();

    const nextChoice = choices[nextIndex];

    if (nextChoice === undefined) return;
    onSelectTab(nextChoice.id);
    tabRefs.current[nextIndex]?.focus();
  };

  return (
    <>
      <div
        data-slot="track-sheet-header"
        className={cn(
          "flex shrink-0 items-center justify-between gap-2 border-b border-hairline pr-3 pl-4",
          drawer ? "pt-2.5" : "pt-0.5",
        )}
      >
        <div
          role="tablist"
          aria-label={label}
          className="flex min-w-0 items-center gap-5 overflow-x-auto"
        >
          {choices.map((choice, index) => {
            const selected = choice.id === activeChoice?.id;

            return (
              <button
                key={choice.id}
                ref={(node) => {
                  tabRefs.current[index] = node;
                }}
                id={`${tabsId}-tab-${choice.id}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={`${tabsId}-panel-${choice.id}`}
                tabIndex={selected ? 0 : -1}
                onKeyDown={onTabKeyDown}
                onClick={() => onSelectTab(choice.id)}
                className={cn(
                  "relative shrink-0 cursor-pointer py-3 font-sans text-label/label font-semibold whitespace-nowrap transition-colors",
                  selected
                    ? "text-text after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:rounded-t-bar after:bg-accent"
                    : "text-text-muted hover:text-text",
                )}
              >
                {choice.label}
              </button>
            );
          })}
        </div>
        {closeButton}
      </div>
      {activeChoice === undefined ? null : (
        <div
          role="tabpanel"
          id={`${tabsId}-panel-${activeChoice.id}`}
          aria-labelledby={`${tabsId}-tab-${activeChoice.id}`}
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          <TrackColumn key={activeChoice.id} {...activeChoice} tabbed />
        </div>
      )}
      {showFooter ? (
        <div
          data-slot="track-panel-footer"
          className="shrink-0 border-t border-hairline bg-surface/40 px-3 py-2.5"
        >
          {footer}
        </div>
      ) : null}
    </>
  );
}

const pickInitialTab = (choices: ReadonlyArray<TrackChoice>, preferred?: string): string => {
  if (preferred !== undefined && choices.some((choice) => choice.id === preferred))
    return preferred;

  if (choices.some((choice) => choice.id === "subtitles")) return "subtitles";

  return choices[0]?.id ?? "";
};

/**
 * The {@link TrackPanel} in a popover above the player's tracks button on desktop, or a Header
 * Underline tabbed mobile sheet (`sheet={true}`) on phones. Focus moves into the panel when it
 * opens and returns to the button when it closes; Escape closes it.
 *
 * @param sheet - Render a Header Underline tabbed mobile sheet (bottom in portrait, right drawer
 *   in landscape) instead of the multi-column desktop popover.
 * @param sheetPosition - Anchor the mobile sheet at the bottom (`"bottom"`) or right edge
 *   (`"right"`).
 * @param defaultTab - Choice `id` shown when the mobile sheet opens (defaults to `"subtitles"`).
 * @param footerTab - Choice `id` that shows `footer` in the mobile sheet (shown on all tabs when
 *   omitted).
 * @param previewDetail - Omit the modal scrim while `detail` is shown so live changes over the
 *   video remain unobstructed.
 * @param floatingDetail - Compact scrim-free floating bar (such as live subtitle timing) that
 *   replaces the sheet while open.
 * @param trigger - The button that opens it, such as a `PlayerButton` with the captions glyph.
 * @param container - Where it renders; pass the full-screen element so it stays visible there.
 * @param hint - Optional shortcut tooltip shown on the trigger while the popover is closed.
 */
export function TrackPopover({
  sheet = false,
  sheetPosition = "bottom",
  defaultTab,
  footerTab,
  previewDetail = false,
  floatingDetail = null,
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
  readonly sheet?: boolean;
  readonly sheetPosition?: "bottom" | "right" | undefined;
  readonly defaultTab?: string | undefined;
  readonly footerTab?: string | undefined;
  readonly previewDetail?: boolean | undefined;
  readonly floatingDetail?: ReactElement | null | undefined;
  /** A choice's detail view replaces the track list until the viewer goes back. */
  readonly detail?: ReactElement | null;
  /** Full-width controls pinned beneath the track list when `detail` is not active. */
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
  const [selectedTab, setSelectedTab] = useState<string>(() => pickInitialTab(choices, defaultTab));
  const isOpen = open ?? internalOpen;
  const focusReturn = useKeyboardFocusReturn();
  const popoverTrigger = <Popover.Trigger render={trigger} />;

  const activeChoice =
    choices.find((choice) => choice.id === selectedTab) ??
    choices.find((choice) => choice.id === pickInitialTab(choices, defaultTab)) ??
    choices[0];

  const activeTabId = activeChoice?.id ?? "";

  const changeOpen = (next: boolean): void => {
    if (next) setSelectedTab(pickInitialTab(choices, defaultTab));

    if (open === undefined) setInternalOpen(next);
    onOpenChange?.(next);

    if (!next) onClose?.();
  };

  if (sheet) {
    const hasFloating = floatingDetail !== null;
    const hasDetail = detail !== null && detail !== undefined;

    return (
      <Dialog open={isOpen} onOpenChange={changeOpen}>
        <DialogPrimitive.Trigger render={trigger} />
        <DialogContent
          {...keepsShortcutsProps}
          headless
          backdrop={!hasFloating && !(hasDetail && previewDetail)}
          container={container ?? undefined}
          title={label}
          className={cn(
            "overflow-hidden bg-surface-raised p-0",
            hasFloating
              ? "top-auto bottom-4 left-1/2 max-h-none w-[calc(100vw-var(--spacing-6))] max-w-96 -translate-x-1/2 translate-y-0 rounded-card border border-hairline bg-surface-raised shadow-overlay"
              : sheetPosition === "right"
                ? "top-0 right-0 bottom-0 left-auto h-full max-h-none w-96 max-w-[85vw] translate-0 rounded-none border-y-0 border-r-0 border-l border-hairline pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)]"
                : "top-auto bottom-0 left-1/2 max-h-[82dvh] w-full max-w-lg -translate-x-1/2 translate-y-0 rounded-t-card rounded-b-none border-b-0 pb-[env(safe-area-inset-bottom)]",
          )}
        >
          {hasFloating ? (
            floatingDetail
          ) : (
            <>
              {sheetPosition === "bottom" ? (
                <div aria-hidden className="flex shrink-0 justify-center pt-2 pb-0.5">
                  <span className="h-1 w-9 rounded-pill bg-text/20" />
                </div>
              ) : null}
              {hasDetail ? (
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{detail}</div>
              ) : (
                <TrackSheetPanel
                  label={label}
                  choices={choices}
                  activeTabId={activeTabId}
                  onSelectTab={setSelectedTab}
                  footer={footer}
                  footerTab={footerTab}
                  drawer={sheetPosition === "right"}
                  closeButton={
                    <DialogPrimitive.Close
                      aria-label="Close"
                      className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-pill text-text-muted transition-colors hover:bg-text/8 hover:text-text"
                    >
                      <XIcon className="size-4.5" strokeWidth={1.75} aria-hidden />
                    </DialogPrimitive.Close>
                  }
                />
              )}
            </>
          )}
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
