import { cn } from "@lar-media/ui/lib/utils";
import type { Hotkey } from "@tanstack/hotkeys";
import { MinusIcon, PlusIcon, RotateCcwIcon } from "lucide-react";
import { useId, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";

import { KeyHint } from "./key-hint";
import { Keys, ariaKeyShortcuts } from "./keys";

function StepButton({
  label,
  hotkey,
  disabled,
  inline,
  tooltipContainer,
  onClick,
  children,
}: {
  readonly label: string;
  readonly hotkey: Hotkey | undefined;
  readonly disabled: boolean;
  readonly inline: boolean;
  readonly tooltipContainer: HTMLElement | null | undefined;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  const button = (
    <button
      type="button"
      aria-label={label}
      {...(!inline && hotkey !== undefined
        ? { "aria-keyshortcuts": ariaKeyShortcuts(hotkey) }
        : {})}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex shrink-0 cursor-pointer items-center justify-center rounded-inner text-text transition-colors hover:bg-text/10 disabled:cursor-default disabled:opacity-disabled disabled:hover:bg-transparent [&_svg]:size-3.5",
        inline ? "size-6.5" : "h-7 gap-0.5 px-1",
      )}
    >
      {children}
      {!inline && hotkey !== undefined ? <Keys hotkey={hotkey} /> : null}
    </button>
  );

  if (inline && hotkey !== undefined) {
    return (
      <KeyHint
        hotkey={hotkey}
        label={label}
        side="top"
        className="dark"
        container={tooltipContainer}
        disabled={disabled}
      >
        {button}
      </KeyHint>
    );
  }

  return button;
}

/**
 * The subtitle delay control: Earlier and Later (with their keys), the delay in seconds, which
 * takes a typed entry, and Reset. Where the delay cannot apply, every control is disabled and
 * `unavailable` says why. Presentational: the player owns the delay and its steps.
 *
 * @param value - The delay as shown, such as `+0.5` or `0.0`.
 * @param layout - `"column"` stacks inside a narrow track column with inline keycaps and a Delay
 *   label; `"inline"` renders a compact stepper pill with hover {@link KeyHint} tooltips and an
 *   icon-only Reset button.
 * @param tooltipContainer - Where hover tooltips render in inline layout, such as a full-screen
 *   player container.
 * @param onEntry - A typed entry, on Enter or leaving the field; one the player cannot read leaves
 *   `value` as it was.
 */
export function SubtitleDelay({
  value,
  unavailable,
  resettable,
  earlierHotkey,
  laterHotkey,
  layout = "column",
  tooltipContainer,
  onEarlier,
  onLater,
  onReset,
  onEntry,
  className,
}: {
  readonly value: string;
  /** Why the delay cannot apply now, such as `Subtitles are off`; adjustable when undefined. */
  readonly unavailable?: string | undefined;
  /** Whether Reset has a delay to clear. */
  readonly resettable: boolean;
  /** The shortcuts shown on Earlier and Later (inline keycaps in column layout, hover tooltips in inline layout). */
  readonly earlierHotkey?: Hotkey | undefined;
  readonly laterHotkey?: Hotkey | undefined;
  readonly layout?: "column" | "inline";
  /** Where inline hover tooltips render; pass the full-screen container so they stay visible there. */
  readonly tooltipContainer?: HTMLElement | null | undefined;
  readonly onEarlier: () => void;
  readonly onLater: () => void;
  readonly onReset: () => void;
  readonly onEntry: (text: string) => void;
  readonly className?: string;
}) {
  const reasonId = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const disabled = unavailable !== undefined;
  const [wasDisabled, setWasDisabled] = useState(disabled);

  if (disabled !== wasDisabled) {
    setWasDisabled(disabled);

    if (disabled) setDraft(null);
  }

  const typed = disabled ? null : draft;

  const commit = (): void => {
    if (typed === null) return;
    setDraft(null);

    if (typed !== value) onEntry(typed);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "Enter") commit();
    else if (event.key === "Escape") setDraft(null);
  };

  const inline = layout === "inline";

  const caption = (
    <span
      aria-hidden
      className="font-sans text-caption/caption font-medium tracking-caps text-text-muted uppercase"
    >
      Delay
    </span>
  );

  const resetButton = inline ? (
    <button
      type="button"
      aria-label="Reset"
      title="Reset delay"
      disabled={disabled || !resettable}
      onClick={onReset}
      className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-control text-text-muted transition-colors hover:bg-text/10 hover:text-text disabled:cursor-default disabled:opacity-disabled disabled:hover:bg-transparent disabled:hover:text-text-muted [&_svg]:size-3.5"
    >
      <RotateCcwIcon strokeWidth={2} aria-hidden />
    </button>
  ) : (
    <button
      type="button"
      disabled={disabled || !resettable}
      onClick={onReset}
      className="cursor-pointer font-sans text-caption/caption font-medium text-text-muted transition-colors hover:text-text disabled:cursor-default disabled:opacity-disabled disabled:hover:text-text-muted"
    >
      Reset
    </button>
  );

  const stepper = (
    <div
      className={cn(
        "items-center rounded-control bg-text/6 p-0.5",
        inline ? "inline-flex gap-0.5 border border-hairline" : "flex min-w-0 gap-1",
      )}
    >
      <StepButton
        label="Earlier"
        hotkey={earlierHotkey}
        disabled={disabled}
        inline={inline}
        tooltipContainer={tooltipContainer}
        onClick={onEarlier}
      >
        <MinusIcon strokeWidth={2} aria-hidden />
      </StepButton>
      <label
        className={cn(
          "flex items-center justify-center gap-0.5 rounded-inner px-0.5 font-mono text-label/label text-text has-disabled:opacity-disabled has-focus-visible:ring-2 has-focus-visible:ring-accent",
          inline ? "h-6.5 w-14" : "h-7 min-w-0 flex-1",
        )}
      >
        <input
          type="text"
          inputMode="decimal"
          aria-label="Subtitle delay in seconds"
          disabled={disabled}
          value={typed ?? value}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onKeyDown={onKeyDown}
          onBlur={commit}
          className="w-0 min-w-0 flex-1 bg-transparent text-right tabular-nums outline-none"
        />
        <span aria-hidden className="text-text-muted">
          s
        </span>
      </label>
      <StepButton
        label="Later"
        hotkey={laterHotkey}
        disabled={disabled}
        inline={inline}
        tooltipContainer={tooltipContainer}
        onClick={onLater}
      >
        <PlusIcon strokeWidth={2} aria-hidden />
      </StepButton>
    </div>
  );

  const reason = disabled ? (
    <p id={reasonId} className="font-sans text-caption/caption text-text-muted">
      {unavailable}
    </p>
  ) : null;

  return (
    <fieldset
      aria-label="Subtitle delay"
      aria-describedby={disabled ? reasonId : undefined}
      data-slot="subtitle-delay"
      className={cn(
        inline
          ? "flex min-w-0 flex-wrap items-center gap-1.5"
          : "flex min-w-0 shrink-0 flex-col gap-1.5 border-t border-hairline px-4 pt-3 pb-4",
        className,
      )}
    >
      {inline ? (
        <>
          {stepper}
          {resetButton}
        </>
      ) : (
        <>
          <div className="flex items-center justify-between gap-1.5">
            {caption}
            {resetButton}
          </div>
          {stepper}
        </>
      )}
      {reason}
    </fieldset>
  );
}
