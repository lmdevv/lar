import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import { Playback } from "@lar-media/sdk/effect";
import { usePlatform } from "@lar-media/sdk/react";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { useRef, useState } from "react";
import type { ReactElement } from "react";
import { toast } from "sonner";

import type { SubtitleStyle } from "@/playback/subtitle-style";

interface SubtitleAppearance {
  readonly style: SubtitleStyle;
  readonly trigger: ReactElement | null;
  readonly panel: ReactElement | null;
  readonly close: () => void;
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
      onClick: (event: React.MouseEvent<HTMLButtonElement>) => {
        keyboard.current = event.detail === 0;
        setOpen(!open);
      },
    },
  };
}

/** The active style and the Appearance view inside the player's track popover. */
export function useSubtitleAppearance({
  saved,
  enabled,
}: {
  readonly saved: SubtitleStyle;
  readonly enabled: boolean;
}): SubtitleAppearance {
  const platform = usePlatform();
  const { open, close, navigation } = useTrackDetail();
  const [pending, setPending] = useState<SubtitleStyle | null>(null);
  const style = pending ?? saved;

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
    <button
      type="button"
      {...navigation}
      className="flex min-h-10 shrink-0 cursor-pointer items-center justify-between border-t border-hairline px-5 text-body/label text-text-muted hover:text-text"
    >
      Appearance <ChevronRightIcon className="size-4" aria-hidden />
    </button>
  ) : null;

  const panel =
    open && enabled ? (
      <div className="flex max-h-(--available-height) w-80 max-w-(--available-width) flex-col gap-2 overflow-y-auto overscroll-contain rounded-control border border-hairline bg-surface-raised p-3">
        <button
          type="button"
          {...navigation}
          aria-label="Back to tracks"
          className="flex cursor-pointer items-center gap-2 text-body/label font-semibold text-text"
        >
          <ChevronLeftIcon className="size-4" aria-hidden /> Appearance
        </button>
        {Playback.SUBTITLE_APPEARANCE.map(({ field, label, options }) => (
          <div key={field} className="flex items-center gap-2">
            <span className="w-18 shrink-0 text-caption/caption font-medium tracking-caps text-text-muted uppercase">
              {label}
            </span>
            <RadioGroup
              aria-label={label}
              value={style[field]}
              onValueChange={(value) => save({ ...style, [field]: value })}
              className="flex flex-1 gap-1"
            >
              {options.map((option) => (
                <Radio.Root
                  key={option}
                  value={option}
                  className="flex min-h-10 flex-1 cursor-pointer items-center justify-center rounded-inner bg-text/6 text-label/label text-text-muted hover:text-text data-checked:bg-accent data-checked:font-semibold data-checked:text-on-accent"
                >
                  {option.charAt(0).toUpperCase() + option.slice(1)}
                </Radio.Root>
              ))}
            </RadioGroup>
          </div>
        ))}
      </div>
    ) : null;

  return { style, trigger, panel, close };
}
