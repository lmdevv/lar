import type { PlatformSdk } from "@lar-media/sdk/promise";

/** The synced subtitle appearance settings (`core.settings.get`). */
export type SubtitleStyle = Awaited<
  ReturnType<PlatformSdk["core"]["settings"]["get"]>
>["user"]["subtitleStyle"];

/** The default subtitle appearance, matching the core's `subtitleStyle` default. */
export const DEFAULT_SUBTITLE_STYLE: SubtitleStyle = {
  size: "medium",
  color: "white",
  backdrop: "shadow",
};

/** Data attributes applied to the subtitle overlay and `<video>` so shared CSS rules apply `subtitleStyle`. */
export interface SubtitleStyleAttributes {
  readonly "data-subtitle-size": SubtitleStyle["size"];
  readonly "data-subtitle-color": SubtitleStyle["color"];
  readonly "data-subtitle-backdrop": SubtitleStyle["backdrop"];
}

/** Maps `style` to data attributes for subtitle appearance styling. */
export const subtitleStyleAttributes = (style: SubtitleStyle): SubtitleStyleAttributes => ({
  "data-subtitle-size": style.size,
  "data-subtitle-color": style.color,
  "data-subtitle-backdrop": style.backdrop,
});
