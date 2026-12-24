import { cn } from "@lar-media/ui/lib/utils";
import type { Hotkey } from "@tanstack/hotkeys";
import { MinusIcon, PlusIcon, RotateCcwIcon } from "lucide-react";
import { useId, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";

import { KeyHint } from "./key-hint";

function StepButton({
  label,
  hotkey,
  disabled,
  tooltipContainer,
  onClick,
  children,
}: {
  readonly label: string;
  readonly hotkey: Hotkey | undefined;
  readonly disabled: boolean;
  readonly tooltipContainer: HTMLElement | null | undefined;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  const button = (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className="flex size-6.5 shrink-0 cursor-pointer items-center justify-center rounded-inner text-text transition-colors hover:bg-text/10 disabled:cursor-default disabled:opacity-disabled disabled:hover:bg-transparent [&_svg]:size-3.5"
    >
      {children}
    </button>
  );

  if (hotkey === undefined) return button;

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

/**
 * Compact subtitle delay stepper: Earlier and Later (with optional hover shortcut tooltips), a
 * numeric seconds input, and an icon-only Reset button. When `unavailable` is set, every control
 * is disabled and the reason renders beside it (or for assistive technology only when `hideReason`
 * is set).
 */
export function SubtitleDelay({
  value,
  unavailable,
  hideReason = false,
  resettable,
  earlierHotkey,
  laterHotkey,
  tooltipContainer,
  onEarlier,
  onLater,
  onReset,
  onEntry,
  className,
}: {
  /** Formatted delay in seconds, such as `+0.5` or `0.0`. */
  readonly value: string;
  /** Why the delay cannot apply now, such as `Subtitles are off`; adjustable when undefined. */
  readonly unavailable?: string | undefined;
  /** Hide the unavailable text visually while keeping it for assistive technology. */
  readonly hideReason?: boolean | undefined;
  /** Whether Reset has a delay to clear. */
  readonly resettable: boolean;
  readonly earlierHotkey?: Hotkey | undefined;
  readonly laterHotkey?: Hotkey | undefined;
  /** Portal container for hover tooltips, such as a full-screen player container. */
  readonly tooltipContainer?: HTMLElement | null | undefined;
  readonly onEarlier: () => void;
  readonly onLater: () => void;
  readonly onReset: () => void;
  /** Called with typed input on Enter or blur; unparseable text leaves `value` unchanged. */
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

  return (
    <fieldset
      aria-label="Subtitle delay"
      aria-describedby={disabled ? reasonId : undefined}
      data-slot="subtitle-delay"
      className={cn("flex min-w-0 flex-wrap items-center gap-1.5", className)}
    >
      <div className="inline-flex items-center gap-0.5 rounded-control border border-hairline bg-text/6 p-0.5">
        <StepButton
          label="Earlier"
          hotkey={earlierHotkey}
          disabled={disabled}
          tooltipContainer={tooltipContainer}
          onClick={onEarlier}
        >
          <MinusIcon strokeWidth={2} aria-hidden />
        </StepButton>
        <label className="flex h-6.5 w-14 items-center justify-center gap-0.5 rounded-inner px-0.5 font-mono text-label/label text-text has-disabled:opacity-disabled has-focus-visible:ring-2 has-focus-visible:ring-accent">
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
          tooltipContainer={tooltipContainer}
          onClick={onLater}
        >
          <PlusIcon strokeWidth={2} aria-hidden />
        </StepButton>
      </div>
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
      {disabled ? (
        <p
          id={reasonId}
          className={cn("font-sans text-caption/caption text-text-muted", hideReason && "sr-only")}
        >
          {unavailable}
        </p>
      ) : null}
    </fieldset>
  );
}
