import type { ReactNode } from "react";
import { Text as NativeText } from "react-native";
import type { TextProps as NativeTextProps } from "react-native";

const VARIANTS = {
  title: "font-sans-heavy text-title leading-title tracking-display",
  heading: "font-sans-heavy text-heading leading-heading tracking-tight",
  body: "font-sans text-body leading-body",
  bodyMedium: "font-sans-medium text-body leading-body",
  bodyStrong: "font-sans-semibold text-body leading-body",
  label: "font-sans-medium text-label leading-label",
  code: "font-mono-medium text-heading leading-heading",
} as const;

const TONES = {
  default: "text-text",
  muted: "text-text-muted",
  accent: "text-accent-text",
  danger: "text-danger",
  onAccent: "text-on-accent",
  overCamera: "text-over-camera",
  onText: "text-bg",
} as const;

/** Type already large grows less than what is read, so a title still fits a phone. */
const LARGEST = { title: 1.5, heading: 2 } as const;

/** A step of the type scale. */
type TextVariant = keyof typeof VARIANTS;

/** A text color role. */
export type TextTone = keyof typeof TONES;

export interface TextProps extends Omit<NativeTextProps, "children"> {
  readonly variant?: TextVariant;
  readonly tone?: TextTone;
  readonly children?: ReactNode;
}

/**
 * Text in the app's type scale and color roles, which follows Dynamic Type to its largest sizes.
 * Extra classes may set layout, not type or color.
 */
export function Text({ variant = "body", tone = "default", className, ...props }: TextProps) {
  return (
    <NativeText
      className={`${VARIANTS[variant]} ${TONES[tone]} ${className ?? ""}`}
      {...(variant === "title" || variant === "heading"
        ? { maxFontSizeMultiplier: LARGEST[variant] }
        : {})}
      {...props}
    />
  );
}
