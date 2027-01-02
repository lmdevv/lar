import type { LucideIcon } from "lucide-react-native";

import { useThemeColor } from "@/lib/theme-color";

import type { TextTone } from "./text";

/** The theme color a glyph takes in each text tone. */
const TONE_VARIABLES = {
  default: "--color-text",
  muted: "--color-text-muted",
  accent: "--color-accent-text",
  danger: "--color-danger",
  onAccent: "--color-on-accent",
  overCamera: "--color-over-camera",
  onText: "--color-bg",
} as const satisfies Record<TextTone, `--color-${string}`>;

const SIZES = { small: 14, inline: 20, row: 24, state: 56 } as const;

export interface IconProps {
  readonly icon: LucideIcon;
  readonly tone?: TextTone;
  readonly size?: keyof typeof SIZES;
}

/** A Lucide glyph colored by role, hidden from VoiceOver (its control carries the label). */
export function Icon({ icon: Glyph, tone = "default", size = "row" }: IconProps) {
  const color = useThemeColor(TONE_VARIABLES[tone]);

  return (
    <Glyph
      size={SIZES[size]}
      strokeWidth={size === "state" ? 1.25 : 1.75}
      color={color}
      accessibilityElementsHidden
      importantForAccessibility="no"
    />
  );
}
