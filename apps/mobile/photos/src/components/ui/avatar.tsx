import { View } from "react-native";

import { monogram } from "@/lib/me";

import { Text } from "./text";

const SIZES = {
  bar: { circle: "size-9", variant: "bodyStrong" },
  large: { circle: "size-20", variant: "title" },
} as const;

/** A circle with the person's initial. Decorative: what it sits in carries the name. */
export function Avatar({
  name,
  size,
}: {
  readonly name: string;
  readonly size: keyof typeof SIZES;
}) {
  const { circle, variant } = SIZES[size];

  return (
    <View
      className={`items-center justify-center rounded-pill bg-accent ${circle}`}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Text variant={variant} tone="onAccent" maxFontSizeMultiplier={1}>
        {monogram(name)}
      </Text>
    </View>
  );
}
