import type { ComponentRef, Ref } from "react";
import { TextInput, View } from "react-native";
import type { TextInputProps } from "react-native";

import { Text } from "./text";

export interface FieldProps extends Omit<TextInputProps, "style" | "className"> {
  readonly label: string;
  readonly ref?: Ref<ComponentRef<typeof TextInput>>;
}

/** A labeled single-line field. */
export function Field({ label, ref, ...props }: FieldProps) {
  return (
    <View className="gap-2">
      <Text variant="label" tone="muted">
        {label}
      </Text>
      <TextInput
        ref={ref}
        accessibilityLabel={label}
        className="min-h-13 rounded-control bg-surface px-4 py-3 font-sans text-body text-text"
        placeholderTextColorClassName="accent-text-muted"
        selectionColorClassName="accent-accent-text"
        cursorColorClassName="accent-accent-text"
        autoCorrect={false}
        {...props}
      />
    </View>
  );
}
