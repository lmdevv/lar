/** The synced subtitle appearance settings (`core.settings.get`). */
export interface SubtitleStyle {
  readonly size: "small" | "medium" | "large";
  readonly color: "white" | "yellow";
  readonly backdrop: "none" | "shadow" | "box";
}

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

/** Maps `style` (or the default when absent) to data attributes for subtitle appearance styling. */
export const subtitleStyleAttributes = (
  style: SubtitleStyle | null | undefined,
): SubtitleStyleAttributes => {
  const resolved = style ?? DEFAULT_SUBTITLE_STYLE;

  return {
    "data-subtitle-size": resolved.size,
    "data-subtitle-color": resolved.color,
    "data-subtitle-backdrop": resolved.backdrop,
  };
};
