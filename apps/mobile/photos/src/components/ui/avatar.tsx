import { View } from "react-native";

import { monogram } from "@/lib/me";

import { Text } from "./text";

/** A circle with the person's initial. Decorative: what it sits in carries the name. */
export function Avatar({ name }: { readonly name: string }) {
  return (
    <View
      className="size-20 items-center justify-center rounded-pill bg-accent"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Text variant="title" tone="onAccent" maxFontSizeMultiplier={1}>
        {monogram(name)}
      </Text>
    </View>
  );
}
