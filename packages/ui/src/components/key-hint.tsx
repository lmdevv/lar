import { Tooltip } from "@base-ui/react/tooltip";
import { Keys, ariaKeyShortcuts } from "@lar-media/ui/components/keys";
import { cn } from "@lar-media/ui/lib/utils";
import type { Hotkey } from "@tanstack/hotkeys";
import { Fragment, useState } from "react";
import type { ReactElement, ReactNode } from "react";

/** What a {@link KeyHint} names and where its tooltip sits relative to its trigger. */
export interface KeyHintSpec {
  readonly hotkey?: Hotkey | undefined;
  /** Alternative shortcuts for the same action, drawn after `/` separators. */
  readonly alternatives?: ReadonlyArray<Hotkey> | undefined;
  readonly label: string;
  readonly side?: "top" | "bottom" | "left" | "right" | undefined;
  readonly className?: string | undefined;
}

/** Shares one hover delay across a group of {@link KeyHint}s so adjacent hints open at once. */
export function KeyHintProvider({ children }: { readonly children: ReactNode }) {
  return (
    <Tooltip.Provider delay={300} closeDelay={0}>
      {children}
    </Tooltip.Provider>
  );
}

/**
 * Names an action and optionally draws its shortcut in a tooltip beside it: after a short hover,
 * at once on keyboard focus, and never for a touch. When `hotkey` is given, the action carries
 * `aria-keyshortcuts`.
 *
 * @param children - The action, a single element; it becomes the trigger.
 */
export function KeyHint({
  hotkey,
  alternatives,
  label,
  side = "top",
  className,
  container,
  disabled,
  children,
}: KeyHintSpec & {
  readonly container?: HTMLElement | null | undefined;
  readonly disabled?: boolean | undefined;
  readonly children: ReactElement;
}) {
  const shortcuts =
    hotkey === undefined
      ? []
      : [hotkey, ...(alternatives ?? [])].flatMap((candidate) => {
          const shortcut = ariaKeyShortcuts(candidate);

          return shortcut === undefined ? [] : [shortcut];
        });

  const keyShortcuts = shortcuts.length === 0 ? undefined : shortcuts.join(" ");

  const [open, setOpen] = useState(false);

  if (disabled === true && open) setOpen(false);

  const onOpenChange: Tooltip.Root.Props["onOpenChange"] = (next, details) => {
    if (!next && details.reason === "escape-key") {
      // A tooltip is passive chrome, not a modal layer: let Escape close it while passing the key
      // through to the screen underneath, such as leaving playback.
      details.cancel();
      details.allowPropagation();
    }

    setOpen(next);
  };

  return (
    <Tooltip.Root
      open={disabled === true ? false : open}
      onOpenChange={onOpenChange}
      disabled={disabled}
      disableHoverablePopup
    >
      <Tooltip.Trigger
        delay={300}
        closeDelay={0}
        render={children}
        aria-keyshortcuts={keyShortcuts}
      />
      <Tooltip.Portal container={container}>
        <Tooltip.Positioner
          side={side}
          sideOffset={10}
          collisionPadding={12}
          className="pointer-events-none z-50"
        >
          <Tooltip.Popup
            data-slot="key-hint"
            className={cn(
              "flex items-center gap-2 rounded-control border border-hairline bg-surface-raised py-1.5 font-sans text-label/label font-semibold text-text shadow-overlay transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0 pointer-coarse:hidden",
              hotkey === undefined ? "px-2.5" : "pr-1.5 pl-2.5",
              className,
            )}
          >
            {label}
            {hotkey === undefined ? null : alternatives !== undefined && alternatives.length > 0 ? (
              <span className="inline-flex items-center gap-1">
                <Keys hotkey={hotkey} />
                {alternatives.map((alt, index) => (
                  <Fragment key={index}>
                    <span aria-hidden className="text-caption/caption font-regular text-text-muted">
                      /
                    </span>
                    <Keys hotkey={alt} />
                  </Fragment>
                ))}
              </span>
            ) : (
              <Keys hotkey={hotkey} />
            )}
          </Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

/** Wraps `children` in a {@link KeyHint} when `hint` is provided, or returns `children` as is. */
export function OptionalKeyHint({
  hint,
  container,
  disabled,
  children,
}: {
  readonly hint?: KeyHintSpec | undefined;
  readonly container?: HTMLElement | null | undefined;
  readonly disabled?: boolean | undefined;
  readonly children: ReactElement;
}) {
  if (hint === undefined) return children;

  return (
    <KeyHint {...hint} container={container} disabled={disabled}>
      {children}
    </KeyHint>
  );
}
