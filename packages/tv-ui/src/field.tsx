/**
 * Text entry for the TV.
 */
import { useRef } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import type { TextInputInstance, TextInputProps } from "react-native";

import { useFocusLift } from "./focus";
import { TvIcon } from "./icons";
import type { TvIconName } from "./icons";
import { useTvTheme } from "./theme";

/** Props for `TvTextField`. */
export interface TvTextFieldProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly onSubmit?: (() => void) | undefined;
  /** Names the field on screen while it is empty, and to VoiceOver always. */
  readonly placeholder: string;
  readonly kind?: "text" | "address" | "password" | undefined;
  /** Sits before the text. */
  readonly icon?: TvIconName | undefined;
  readonly preferredFocus?: boolean | undefined;
}

const KIND_PROPS = {
  text: { returnKeyType: "search" },
  address: { keyboardType: "url", returnKeyType: "go" },
  password: { secureTextEntry: true, returnKeyType: "go" },
} as const satisfies Record<string, TextInputProps>;

/**
 * One line of large text over a rule, which turns white on focus. Selecting it opens the tvOS
 * keyboard, which also takes dictation. The native input stays out of sight and out of the focus
 * order, because tvOS draws its own white capsule over a focused one.
 */
export function TvTextField({
  value,
  onChange,
  onSubmit,
  placeholder,
  kind = "text",
  icon,
  preferredFocus = false,
}: TvTextFieldProps) {
  const theme = useTvTheme();
  const input = useRef<TextInputInstance>(null);
  const { focused, focusProps } = useFocusLift(1, { preferred: preferredFocus });
  const empty = value === "";
  const shown = kind === "password" ? "•".repeat(value.length) : value;

  const caret = (
    <View
      style={[
        styles.caret,
        empty ? styles.caretBefore : styles.caretAfter,
        { backgroundColor: theme.accent },
      ]}
    />
  );

  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={placeholder}
        accessibilityValue={empty ? undefined : { text: shown }}
        onPress={() => input.current?.focus()}
        {...focusProps}
      >
        <View style={styles.line}>
          {icon === undefined ? null : (
            <TvIcon name={icon} color={focused ? theme.text : theme.textSubtle} size={48} />
          )}
          {focused && empty ? caret : null}
          <Text
            style={[
              styles.text,
              { color: empty ? (focused ? theme.textMuted : theme.textSubtle) : theme.text },
            ]}
            numberOfLines={1}
          >
            {empty ? placeholder : shown}
          </Text>
          {focused && !empty ? caret : null}
        </View>
        <View style={[styles.rule, { backgroundColor: focused ? theme.text : theme.hairline }]} />
      </Pressable>
      <TextInput
        ref={input}
        focusable={false}
        value={value}
        onChangeText={onChange}
        onSubmitEditing={onSubmit}
        placeholder={placeholder}
        autoCapitalize="none"
        autoCorrect={false}
        {...KIND_PROPS[kind]}
        style={styles.input}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  line: {
    height: 84,
    flexDirection: "row",
    alignItems: "center",
    gap: 20,
  },
  text: {
    flexShrink: 1,
    fontFamily: "InterTight-SemiBold",
    fontSize: 54,
    lineHeight: 80,
    letterSpacing: -1.2,
  },
  caret: {
    width: 4,
    height: 52,
  },
  caretBefore: {
    marginRight: -12,
  },
  caretAfter: {
    marginLeft: -12,
  },
  rule: {
    height: 2,
  },
  input: {
    position: "absolute",
    width: 1,
    height: 1,
    opacity: 0,
  },
});
