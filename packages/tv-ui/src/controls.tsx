/**
 * Buttons and rows for the Siri Remote. A focused button turns solid white. A focused row, which is
 * far wider, takes a light wash.
 */
import { Image } from "expo-image";
import { Animated, Pressable, StyleSheet, Text, View } from "react-native";

import { LoadingCube } from "./cube";
import { useFocusLift } from "./focus";
import { TvIcon } from "./icons";
import type { TvIconName } from "./icons";
import { FOCUS_FILL, FOCUS_INK, FOCUS_WASH, useTvTheme } from "./theme";
import { TYPE } from "./type";

/** How far a control's fill reaches past its content. */
export const CONTROL_BLEED = 28;

/** Props for `FocusButton`. */
export interface FocusButtonProps {
  readonly label: string;
  readonly onPress: () => void;
  readonly icon?: TvIconName | undefined;
  /** `primary` is what most people came for; `quiet` shows only its icon until it holds focus. */
  readonly rank?: "primary" | "quiet" | undefined;
  /** `small` is for choices that rank under the main nav. */
  readonly size?: "small" | undefined;
  /** Dims the label while another choice in the same row is the chosen one. */
  readonly muted?: boolean | undefined;
  readonly selected?: boolean | undefined;
  /** Draws nothing until focus comes back to the button, which keeps its place for the remote. */
  readonly concealed?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly preferredFocus?: boolean | undefined;
  readonly accessibilityLabel?: string | undefined;
  readonly onFocus?: (() => void) | undefined;
  readonly onBlur?: (() => void) | undefined;
}

/** A labelled action. */
export function FocusButton({
  label,
  onPress,
  icon,
  rank,
  size,
  muted = false,
  selected,
  concealed = false,
  disabled = false,
  preferredFocus = false,
  accessibilityLabel,
  onFocus,
  onBlur,
}: FocusButtonProps) {
  const theme = useTvTheme();

  const { focused, scale, focusProps } = useFocusLift(1.04, {
    preferred: preferredFocus,
    onFocus,
    onBlur,
  });

  const ink = focused ? FOCUS_INK : muted ? theme.textSubtle : theme.text;
  const iconOnly = rank === "quiet" && icon !== undefined && !focused;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={selected === undefined ? undefined : { selected }}
      disabled={disabled}
      onPress={onPress}
      {...focusProps}
    >
      <Animated.View
        style={[
          styles.button,
          rank === undefined ? undefined : styles[rank],
          size === undefined ? undefined : styles[size],
          iconOnly ? styles.iconOnly : undefined,
          focused ? styles.filled : undefined,
          disabled ? styles.disabled : undefined,
          concealed && !focused ? styles.concealed : undefined,
          { transform: [{ scale }] },
        ]}
      >
        {icon === undefined ? null : <TvIcon name={icon} color={ink} size={32} />}
        {iconOnly ? null : (
          <Text
            style={[size === "small" ? TYPE.choice : TYPE.row, { color: ink }]}
            numberOfLines={1}
          >
            {label}
          </Text>
        )}
      </Animated.View>
    </Pressable>
  );
}

/** Props for `FocusIconButton`. */
export interface FocusIconButtonProps {
  readonly icon: TvIconName;
  readonly accessibilityLabel: string;
  readonly onPress: () => void;
  readonly size?: number | undefined;
  /** Draws the icon in the accent colour, for a mode that is on. */
  readonly active?: boolean | undefined;
  /** Keeps a resting circle, for the one action its row is built around. */
  readonly rank?: "primary" | undefined;
  readonly disabled?: boolean | undefined;
  readonly preferredFocus?: boolean | undefined;
  readonly onFocus?: (() => void) | undefined;
}

/** An action whose icon says it all. */
export function FocusIconButton({
  icon,
  accessibilityLabel,
  onPress,
  size = 72,
  active = false,
  rank,
  disabled = false,
  preferredFocus = false,
  onFocus,
}: FocusIconButtonProps) {
  const theme = useTvTheme();
  const { focused, scale, focusProps } = useFocusLift(1.06, { preferred: preferredFocus, onFocus });

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={active ? { selected: true } : undefined}
      disabled={disabled}
      onPress={onPress}
      {...focusProps}
    >
      <Animated.View
        style={[
          styles.iconButton,
          rank === undefined ? undefined : styles[rank],
          focused ? styles.filled : undefined,
          disabled ? styles.disabled : undefined,
          { width: size, height: size, borderRadius: size / 2, transform: [{ scale }] },
        ]}
      >
        <TvIcon
          name={icon}
          color={focused ? FOCUS_INK : active ? theme.accent : theme.text}
          size={Math.round(size * 0.5)}
        />
      </Animated.View>
    </Pressable>
  );
}

/** Props for `FocusRow`. */
export interface FocusRowProps {
  readonly title: string;
  readonly subtitle?: string | undefined;
  /** A time, count, or current value at the row's end. */
  readonly detail?: string | undefined;
  readonly leadingIcon?: TvIconName | undefined;
  /** An artwork, or null for one the library lacks. */
  readonly leadingImageUrl?: string | null | undefined;
  /** A track number. */
  readonly leadingText?: string | undefined;
  /** Marks the playing item with a cube whose faces light in turn. */
  readonly playing?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly preferredFocus?: boolean | undefined;
  readonly accessibilityLabel?: string | undefined;
  readonly onPress: () => void;
  readonly onFocus?: (() => void) | undefined;
}

/** One line of a list. */
export function FocusRow({
  title,
  subtitle,
  detail,
  leadingIcon,
  leadingImageUrl,
  leadingText,
  playing = false,
  disabled = false,
  preferredFocus = false,
  accessibilityLabel,
  onPress,
  onFocus,
}: FocusRowProps) {
  const theme = useTvTheme();
  const { focused, focusProps } = useFocusLift(1, { preferred: preferredFocus, onFocus });
  const titleInk = playing && !focused ? theme.accent : theme.text;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        accessibilityLabel ?? (subtitle === undefined ? title : `${title}, ${subtitle}`)
      }
      accessibilityValue={detail === undefined ? undefined : { text: detail }}
      accessibilityState={playing ? { selected: true } : undefined}
      disabled={disabled}
      onPress={onPress}
      {...focusProps}
    >
      <View
        style={[
          styles.row,
          focused ? styles.washed : undefined,
          disabled ? styles.disabled : undefined,
        ]}
      >
        {leadingText === undefined && !(playing && leadingImageUrl === undefined) ? null : (
          <View style={styles.rowIndex}>
            {playing ? (
              <LoadingCube size={34} label="Playing" />
            ) : (
              <Text style={[TYPE.mono, { color: theme.textMuted }]}>{leadingText}</Text>
            )}
          </View>
        )}
        {leadingIcon === undefined ? null : (
          <TvIcon name={leadingIcon} color={theme.text} size={32} />
        )}
        {leadingImageUrl === undefined ? null : (
          <View style={[styles.rowArt, { backgroundColor: theme.surface }]}>
            {leadingImageUrl === null ? (
              <TvIcon name="music" color={theme.textSubtle} size={28} />
            ) : (
              <Image source={{ uri: leadingImageUrl }} style={styles.rowImage} contentFit="cover" />
            )}
          </View>
        )}

        <View style={styles.rowBody}>
          <View style={styles.rowTitle}>
            {playing && leadingImageUrl !== undefined ? (
              <LoadingCube size={26} label="Playing" />
            ) : null}
            <Text style={[TYPE.row, styles.rowName, { color: titleInk }]} numberOfLines={1}>
              {title}
            </Text>
          </View>
          {subtitle === undefined ? null : (
            <Text style={[TYPE.caption, { color: theme.textMuted }]} numberOfLines={1}>
              {subtitle}
            </Text>
          )}
        </View>

        {detail === undefined ? null : (
          <Text style={[TYPE.mono, { color: theme.textMuted }]} numberOfLines={1}>
            {detail}
          </Text>
        )}
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  filled: {
    backgroundColor: FOCUS_FILL,
    shadowColor: "#000000",
    shadowOpacity: 0.45,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 12 },
  },
  washed: {
    backgroundColor: FOCUS_WASH,
  },
  disabled: {
    opacity: 0.55,
  },
  concealed: {
    opacity: 0,
  },
  button: {
    height: 72,
    paddingHorizontal: CONTROL_BLEED,
    borderRadius: 36,
    flexDirection: "row",
    alignItems: "center",
    gap: 16,
  },
  primary: {
    backgroundColor: "rgba(255,255,255,0.24)",
  },
  quiet: {
    backgroundColor: "rgba(255,255,255,0.18)",
  },
  small: {
    height: 56,
    paddingHorizontal: 22,
  },
  iconOnly: {
    width: 72,
    paddingHorizontal: 0,
    justifyContent: "center",
  },
  iconButton: {
    alignItems: "center",
    justifyContent: "center",
  },
  row: {
    minHeight: 88,
    marginHorizontal: -CONTROL_BLEED,
    paddingHorizontal: CONTROL_BLEED,
    paddingVertical: 14,
    borderRadius: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 24,
  },
  rowTitle: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  rowName: {
    flexShrink: 1,
  },
  rowIndex: {
    width: 44,
  },
  rowArt: {
    width: 72,
    height: 72,
    borderRadius: 6,
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
  },
  rowImage: {
    width: 72,
    height: 72,
  },
  rowBody: {
    flex: 1,
  },
});
