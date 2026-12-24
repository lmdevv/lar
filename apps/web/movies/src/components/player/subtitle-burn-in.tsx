import type { SubtitleTrack } from "@lar-media/contracts/media-playback";
import { Playback } from "@lar-media/sdk/effect";
import { Switch } from "@lar-media/ui/components/switch";
import { cn } from "@lar-media/ui/lib/utils";
import { useId } from "react";

/** Whether the selected subtitle track hides burn-in, requires it, or offers a manual toggle. */
export type SubtitleBurnInState =
  | { readonly kind: "hidden" }
  | { readonly kind: "required"; readonly reason: "image" | "styled" }
  | {
      readonly kind: "toggle";
      readonly checked: boolean;
      readonly pending: "burning" | "unburning" | null;
      readonly casting: boolean;
    };

/**
 * Derives the burn-in control state for the currently selected subtitle track.
 *
 * @param options.track - Selected subtitle track from the negotiated stream, or null when subtitles
 *   are off or not yet loaded.
 * @param options.requested - Whether burn-in is currently requested on the playback controller.
 * @param options.loadedBurnedIn - Whether the currently playing stream burns this track into video.
 * @param options.casting - Whether playback is handed off to a Chromecast.
 */
export const subtitleBurnInState = ({
  track,
  requested,
  loadedBurnedIn,
  casting,
}: {
  readonly track: Pick<SubtitleTrack, "kind" | "codec"> | null;
  readonly requested: boolean;
  readonly loadedBurnedIn: boolean;
  readonly casting: boolean;
}): SubtitleBurnInState => {
  if (track === null) return { kind: "hidden" };

  if (Playback.needsSubtitleBurnIn(track)) {
    return { kind: "required", reason: track.kind === "bitmap" ? "image" : "styled" };
  }

  const pending =
    requested && !loadedBurnedIn ? "burning" : !requested && loadedBurnedIn ? "unburning" : null;

  return { kind: "toggle", checked: requested, pending, casting };
};

const requiredDetail = (reason: "image" | "styled"): string =>
  reason === "image" ? "Required for image subtitles" : "Required for styled subtitles";

const toggleDetail = (state: Extract<SubtitleBurnInState, { readonly kind: "toggle" }>): string => {
  if (state.pending === "burning") return "Burning into video…";

  if (state.pending === "unburning") return "Switching back…";

  if (state.checked) return "Burned into video · transcoding";

  return state.casting ? "Rendered on TV" : "Rendered by player";
};

/**
 * Subtitle burn-in control shown in the player's subtitle menu footer: a toggle switch for plain
 * text tracks, a read-only notice for tracks that require server burn-in, or nothing when subtitles
 * are off.
 */
export function SubtitleBurnInControl({
  state,
  onToggle,
  className,
}: {
  readonly state: SubtitleBurnInState;
  readonly onToggle: (burn: boolean) => void;
  readonly className?: string;
}) {
  const switchId = useId();
  const statusId = useId();

  if (state.kind === "hidden") return null;

  if (state.kind === "required") {
    return (
      <div
        data-slot="subtitle-burn-in"
        className={cn(
          "flex min-w-0 shrink-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 border-t border-hairline/70 pt-2.5 font-sans",
          className,
        )}
      >
        <span className="text-label/label font-medium text-text">Burned into video</span>
        <span className="text-caption/caption text-text-muted">{requiredDetail(state.reason)}</span>
      </div>
    );
  }

  return (
    <label
      htmlFor={switchId}
      data-slot="subtitle-burn-in"
      className={cn(
        "flex min-w-0 shrink-0 cursor-pointer items-center justify-between gap-3 border-t border-hairline/70 pt-2.5 font-sans",
        className,
      )}
    >
      <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="text-label/label font-medium text-text">Burn into video</span>
        <span id={statusId} className="text-caption/caption text-text-muted">
          {toggleDetail(state)}
        </span>
      </span>
      <Switch
        id={switchId}
        aria-label="Burn into video"
        aria-describedby={statusId}
        checked={state.checked}
        onCheckedChange={onToggle}
      />
    </label>
  );
}
