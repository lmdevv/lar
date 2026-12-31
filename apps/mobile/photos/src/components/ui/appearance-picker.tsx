import { Host, Picker, Text } from "@expo/ui/swift-ui";
import { accessibilityLabel, pickerStyle, tag } from "@expo/ui/swift-ui/modifiers";
import { useState } from "react";

import { loadAppearance, saveAppearance } from "@/lib/appearance";
import type { Appearance } from "@/lib/appearance";

const OPTIONS = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const satisfies ReadonlyArray<{ readonly value: Appearance; readonly label: string }>;

/** The theme this device uses, as iOS's segmented control. */
export function AppearancePicker() {
  const [appearance, setAppearance] = useState(loadAppearance);

  return (
    <Host matchContents={{ vertical: true }} style={{ width: "100%" }}>
      <Picker
        selection={appearance}
        onSelectionChange={(next) => {
          setAppearance(next);
          saveAppearance(next);
        }}
        modifiers={[pickerStyle("segmented"), accessibilityLabel("Appearance")]}
      >
        {OPTIONS.map(({ value, label }) => (
          <Text key={value} modifiers={[tag(value)]}>
            {label}
          </Text>
        ))}
      </Picker>
    </Host>
  );
}
