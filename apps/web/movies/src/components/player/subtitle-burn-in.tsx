import type { SubtitleTrack } from "@lar-media/contracts/media-playback";
import { Playback } from "@lar-media/sdk/effect";
import { KeyHint } from "@lar-media/ui/components/key-hint";
import { cn } from "@lar-media/ui/lib/utils";
import { FlameIcon } from "lucide-react";

/** Whether the selected subtitle track hides burn-in, requires it, or offers a manual toggle. */
export type SubtitleBurnInState =
  | { readonly kind: "hidden" }
  | { readonly kind: "required"; readonly reason: "image" | "styled" }
  | {
      readonly kind: "toggle";
      readonly checked: boolean;
      readonly pending: "burning" | "unburning" | null;
    };

/**
 * Derives the burn-in control state for the currently selected subtitle track.
 *
 * @param options.track - Selected subtitle track from the negotiated stream, or null when subtitles
 *   are off or not yet loaded.
 * @param options.requested - Whether burn-in is currently requested on the playback controller.
 * @param options.loadedBurnedIn - Whether the currently playing stream burns this track into video.
 */
export const subtitleBurnInState = ({
  track,
  requested,
  loadedBurnedIn,
}: {
  readonly track: Pick<SubtitleTrack, "kind" | "codec"> | null;
  readonly requested: boolean;
  readonly loadedBurnedIn: boolean;
}): SubtitleBurnInState => {
  if (track === null) return { kind: "hidden" };

  if (Playback.needsSubtitleBurnIn(track)) {
    return { kind: "required", reason: track.kind === "bitmap" ? "image" : "styled" };
  }

  const pending =
    requested && !loadedBurnedIn ? "burning" : !requested && loadedBurnedIn ? "unburning" : null;

  return { kind: "toggle", checked: requested, pending };
};

const requiredTooltip = (reason: "image" | "styled"): string =>
  reason === "image"
    ? "Burned into video · required for image subtitles"
    : "Burned into video · required for styled subtitles";

const toggleTooltip = (
  state: Extract<SubtitleBurnInState, { readonly kind: "toggle" }>,
): string => {
  if (state.pending === "burning") return "Burning into video…";

  if (state.pending === "unburning") return "Switching back…";

  return state.checked ? "Stop burning into video" : "Burn into video";
};

/**
 * Compact icon control in the tracks footer: toggles server subtitle burn-in for plain text
 * tracks, indicates mandatory burn-in for image/styled tracks, or renders nothing when subtitles
 * are off.
 */
export function SubtitleBurnInControl({
  state,
  tooltipContainer,
  onToggle,
  className,
}: {
  readonly state: SubtitleBurnInState;
  readonly tooltipContainer?: HTMLElement | null | undefined;
  readonly onToggle: (burn: boolean) => void;
  readonly className?: string;
}) {
  if (state.kind === "hidden") return null;

  if (state.kind === "required") {
    const label = requiredTooltip(state.reason);

    return (
      <KeyHint label={label} side="top" className="dark" container={tooltipContainer}>
        <button
          type="button"
          data-slot="subtitle-burn-in"
          aria-label={label}
          aria-pressed="true"
          aria-disabled="true"
          onClick={(event) => event.preventDefault()}
          className={cn(
            "flex size-7 shrink-0 cursor-default items-center justify-center rounded-control bg-accent/12 text-accent/70 [&_svg]:size-3.5",
            className,
          )}
        >
          <FlameIcon strokeWidth={1.75} aria-hidden />
        </button>
      </KeyHint>
    );
  }

  const label = state.checked ? "Stop burning subtitles into video" : "Burn subtitles into video";

  return (
    <KeyHint label={toggleTooltip(state)} side="top" className="dark" container={tooltipContainer}>
      <button
        type="button"
        data-slot="subtitle-burn-in"
        aria-label={label}
        aria-pressed={state.checked}
        onClick={() => onToggle(!state.checked)}
        className={cn(
          "flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-control transition-colors [&_svg]:size-3.5",
          state.checked
            ? "bg-accent/18 text-accent hover:bg-accent/25"
            : "text-text-muted hover:bg-text/10 hover:text-text",
          className,
        )}
      >
        <FlameIcon
          strokeWidth={1.75}
          aria-hidden
          className={state.pending === null ? undefined : "animate-pulse"}
        />
      </button>
    </KeyHint>
  );
}
