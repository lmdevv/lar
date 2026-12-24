import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import { Playback } from "@lar-media/sdk/effect";
import { usePlatform } from "@lar-media/sdk/react";
import { KeyHint } from "@lar-media/ui/components/key-hint";
import { cn } from "@lar-media/ui/lib/utils";
import { ChevronLeftIcon, TypeIcon } from "lucide-react";
import { useRef, useState } from "react";
import type { MouseEvent, ReactElement, ReactNode, Ref } from "react";
import { toast } from "sonner";

import type { SubtitleStyle } from "@/playback/subtitle-style";

interface SubtitleAppearance {
  readonly style: SubtitleStyle;
  readonly open: boolean;
  readonly trigger: ReactElement | null;
  readonly chipTrigger: ReactElement | null;
  readonly panel: ReactElement | null;
  readonly close: () => void;
}

export function SubtitleUtilityButton({
  label,
  tooltip,
  tooltipContainer,
  tooltipDisabled = false,
  buttonRef,
  onClick,
  children,
}: {
  readonly label: string;
  readonly tooltip: string;
  readonly tooltipContainer?: HTMLElement | null | undefined;
  readonly tooltipDisabled?: boolean | undefined;
  readonly buttonRef?: Ref<HTMLButtonElement> | undefined;
  readonly onClick: (event: MouseEvent<HTMLButtonElement>) => void;
  readonly children: ReactNode;
}): ReactElement {
  return (
    <KeyHint
      label={tooltip}
      side="top"
      className="dark"
      container={tooltipContainer}
      disabled={tooltipDisabled}
    >
      <button
        ref={buttonRef}
        type="button"
        aria-label={label}
        onClick={onClick}
        className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-control text-text-muted transition-colors hover:bg-text/10 hover:text-text [&_svg]:size-3.5"
      >
        {children}
      </button>
    </KeyHint>
  );
}

/** Keep focus on the navigation button when switching a tracks panel by keyboard. */
export function useTrackDetail() {
  const keyboard = useRef(false);
  const [open, setOpen] = useState(false);

  const close = () => {
    keyboard.current = false;
    setOpen(false);
  };

  const focusAfterSwitch = (button: HTMLButtonElement | null): void => {
    if (button !== null && keyboard.current) {
      button.focus();
      keyboard.current = false;
    }
  };

  return {
    open,
    close,
    navigation: {
      ref: focusAfterSwitch,
      onClick: (event: MouseEvent<HTMLButtonElement>) => {
        keyboard.current = event.detail === 0;
        setOpen(!open);
      },
    },
  };
}

export function SubtitleAppearancePanel({
  style,
  sheet = false,
  backRef,
  onBack,
  onChange,
}: {
  readonly style: SubtitleStyle;
  readonly sheet?: boolean | undefined;
  readonly backRef?: Ref<HTMLButtonElement> | undefined;
  readonly onBack: (event: MouseEvent<HTMLButtonElement>) => void;
  readonly onChange: (next: SubtitleStyle) => void;
}): ReactElement {
  return (
    <div
      className={cn(
        "flex flex-col gap-4 overflow-y-auto overscroll-contain bg-surface-raised p-5 text-text short:gap-2.5 short:p-3",
        sheet
          ? "min-h-0 flex-1"
          : "max-h-(--available-height) w-90 max-w-(--available-width) rounded-control border border-hairline",
      )}
    >
      <button
        ref={backRef}
        type="button"
        onClick={onBack}
        aria-label="Back to tracks"
        className="flex w-fit cursor-pointer items-center gap-1.5 text-body/label font-semibold text-text hover:text-text-muted"
      >
        <ChevronLeftIcon className="size-4" aria-hidden /> Appearance
      </button>
      <div className="flex flex-col gap-2.5 short:gap-2">
        {Playback.SUBTITLE_APPEARANCE.map(({ field, label, options }) => (
          <div key={field} className="flex items-center gap-3">
            <span className="w-20 shrink-0 text-caption/caption font-medium tracking-caps text-text-muted uppercase">
              {label}
            </span>
            <RadioGroup
              aria-label={label}
              value={style[field]}
              onValueChange={(value) => onChange({ ...style, [field]: value })}
              className="flex flex-1 gap-1"
            >
              {options.map((option) => (
                <Radio.Root
                  key={option}
                  value={option}
                  className="flex min-h-7 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-inner border border-transparent bg-transparent px-2 text-label/label font-medium text-text-muted transition-colors hover:bg-text/5 hover:text-text data-checked:border-text/15 data-checked:bg-text/10 data-checked:font-semibold data-checked:text-text"
                >
                  {field === "color" ? (
                    <span
                      aria-hidden
                      className={cn(
                        "size-2.5 shrink-0 rounded-pill border border-hairline",
                        option === "yellow" ? "bg-subtitle-yellow" : "bg-dark-text",
                      )}
                    />
                  ) : null}
                  {option.charAt(0).toUpperCase() + option.slice(1)}
                </Radio.Root>
              ))}
            </RadioGroup>
          </div>
        ))}
      </div>
    </div>
  );
}

export function useSubtitleAppearance({
  saved,
  enabled,
  sheet = false,
  tooltipContainer,
}: {
  readonly saved: SubtitleStyle;
  readonly enabled: boolean;
  readonly sheet?: boolean | undefined;
  readonly tooltipContainer?: HTMLElement | null | undefined;
}): SubtitleAppearance {
  const platform = usePlatform();
  const { open, close, navigation } = useTrackDetail();
  const [pending, setPending] = useState<SubtitleStyle | null>(null);
  const style = pending ?? saved;

  if (!enabled && open) close();

  const save = (next: SubtitleStyle): void => {
    setPending(next);
    void platform.core.settings
      .set({ subtitleStyle: next })
      .catch(() => {
        toast.error("Couldn’t save subtitle appearance");
      })
      .finally(() => setPending((current) => (current === next ? null : current)));
  };

  const trigger = enabled ? (
    <SubtitleUtilityButton
      label="Appearance"
      tooltip="Subtitle style"
      tooltipContainer={tooltipContainer}
      tooltipDisabled={open}
      buttonRef={navigation.ref}
      onClick={navigation.onClick}
    >
      <TypeIcon strokeWidth={1.75} aria-hidden />
    </SubtitleUtilityButton>
  ) : null;

  const chipTrigger = enabled ? (
    <button
      ref={navigation.ref}
      type="button"
      aria-label="Appearance"
      onClick={navigation.onClick}
      className="flex h-8.5 min-w-0 flex-1 cursor-pointer items-center justify-center gap-1.5 overflow-hidden rounded-control border border-hairline bg-text/6 px-2 font-sans text-caption/caption font-semibold whitespace-nowrap text-text transition-colors hover:bg-text/12 [&_svg]:size-3.5"
    >
      <TypeIcon strokeWidth={1.75} aria-hidden className="shrink-0" />
      <span className="truncate">Style</span>
    </button>
  ) : null;

  const panel =
    open && enabled ? (
      <SubtitleAppearancePanel
        style={style}
        sheet={sheet}
        backRef={navigation.ref}
        onBack={navigation.onClick}
        onChange={save}
      />
    ) : null;

  return { style, open: open && enabled, trigger, chipTrigger, panel, close };
}
