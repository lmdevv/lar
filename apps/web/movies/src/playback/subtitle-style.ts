/** The synced subtitle appearance settings (`core.settings.get`). */
export interface SubtitleStyle {
  readonly size: "small" | "medium" | "large";
  readonly color: "white" | "yellow";
  readonly backdrop: "none" | "shadow" | "box";
}

/** Clamped `video::cue` font-size parameters: `clamp(minRem, vh, maxRem)`. */
export interface SubtitleFontScale {
  readonly minRem: number;
  readonly vh: number;
  readonly maxRem: number;
}

/**
 * The `video[data-subtitle-size]::cue` font-size scales declared as `--subtitle-font-size-*` in
 * `packages/ui/src/styles/globals.css`.
 */
export const SUBTITLE_FONT_SCALES: Readonly<Record<SubtitleStyle["size"], SubtitleFontScale>> = {
  small: { minRem: 0.875, vh: 2.2, maxRem: 1.5 },
  medium: { minRem: 1.125, vh: 3, maxRem: 2 },
  large: { minRem: 1.5, vh: 4, maxRem: 2.75 },
};

/** CSS custom property holding the `video::cue` font size for `size`. */
export const subtitleFontSizeVar = (size: SubtitleStyle["size"]): string =>
  `--subtitle-font-size-${size}`;

/** CSS `font-size` expression matching `SUBTITLE_FONT_SCALES[size]`. */
export const subtitleFontSizeCss = (size: SubtitleStyle["size"]): string => {
  const { minRem, vh, maxRem } = SUBTITLE_FONT_SCALES[size];

  return `clamp(${String(minRem)}rem, ${String(vh)}vh, ${String(maxRem)}rem)`;
};

/**
 * Computes `video::cue`'s font size in CSS pixels for `size`, matching
 * `clamp(minRem, vh, maxRem)` at `viewportHeightPx` and `rootFontSizePx`.
 */
export const subtitleFontSizePx = (
  size: SubtitleStyle["size"],
  viewportHeightPx: number,
  rootFontSizePx = 16,
): number => {
  if (viewportHeightPx <= 0 || rootFontSizePx <= 0) return 0;

  const { minRem, vh, maxRem } = SUBTITLE_FONT_SCALES[size];
  const minPx = minRem * rootFontSizePx;
  const maxPx = maxRem * rootFontSizePx;
  const fluidPx = (viewportHeightPx * vh) / 100;

  return Math.min(maxPx, Math.max(minPx, fluidPx));
};

/** The default subtitle appearance, matching the core's `subtitleStyle` default. */
export const DEFAULT_SUBTITLE_STYLE: SubtitleStyle = {
  size: "medium",
  color: "white",
  backdrop: "shadow",
};

/** Data attributes applied to `<video>` so `video::cue` rules reflect `subtitleStyle`. */
export interface SubtitleStyleAttributes {
  readonly "data-subtitle-size": SubtitleStyle["size"];
  readonly "data-subtitle-color": SubtitleStyle["color"];
  readonly "data-subtitle-backdrop": SubtitleStyle["backdrop"];
}

/** Maps `style` (or the default when absent) to `<video>` data attributes for `video::cue` styling. */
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
