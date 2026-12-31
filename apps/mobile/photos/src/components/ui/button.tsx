import * as Haptics from "expo-haptics";
import type { LucideIcon } from "lucide-react-native";
import { Pressable } from "react-native";

import { Icon } from "./icon";
import { Text } from "./text";
import type { TextTone } from "./text";

const VARIANTS = {
  primary: { box: "bg-accent", tone: "onAccent" },
  secondary: { box: "bg-surface", tone: "default" },
} as const satisfies Record<string, { readonly box: string; readonly tone: TextTone }>;

export interface ButtonProps {
  readonly label: string;
  readonly onPress: () => void;
  readonly variant?: keyof typeof VARIANTS;
  readonly icon?: LucideIcon;
  readonly disabled?: boolean;
  /** What the button says while its action runs, such as `Signing in…`; it then ignores presses. */
  readonly pending?: string | null;
}

/** A full-width pill action, with a light haptic on primary actions. */
export function Button({
  label,
  onPress,
  variant = "primary",
  icon,
  disabled = false,
  pending = null,
}: ButtonProps) {
  const { box, tone } = VARIANTS[variant];
  const inactive = disabled || pending !== null;
  const shown = pending ?? label;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={shown}
      accessibilityState={{ disabled: inactive, busy: pending !== null }}
      disabled={inactive}
      onPress={() => {
        if (variant === "primary") void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        onPress();
      }}
      className={`min-h-12 flex-row items-center justify-center gap-2 rounded-pill px-6 py-3 active:opacity-80 ${box} ${
        disabled ? "opacity-disabled" : pending === null ? "" : "opacity-muted"
      }`}
    >
      {icon === undefined || pending !== null ? null : (
        <Icon icon={icon} tone={tone} size="inline" />
      )}
      <Text variant="bodyStrong" tone={tone} className="shrink text-center">
        {shown}
      </Text>
    </Pressable>
  );
}
