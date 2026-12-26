/**
 * The bar across the top of an app's main screens.
 */
import type { ReactNode } from "react";
import { Animated, Pressable, StyleSheet, Text, TVFocusGuideView, View } from "react-native";

import { PersonCube, ProductCube } from "./cube";
import { useFocusLift } from "./focus";
import { TV_MARGIN_X } from "./layout";
import { FOCUS_FILL, FOCUS_INK, useTvTheme } from "./theme";
import { TYPE } from "./type";

/** The nav's height, which main screens keep clear of at their top. */
export const TV_NAV_HEIGHT = 144;

/** One destination in `TvTopNav`. */
export interface TvTab<Id extends string> {
  readonly id: Id;
  readonly label: string;
}

/** Props for `TvTopNav`. */
export interface TvTopNavProps<Id extends string> {
  readonly tabs: ReadonlyArray<TvTab<Id>>;
  readonly activeId: Id;
  readonly onSelect: (id: Id) => void;
  readonly username: string;
  readonly onOpenSettings: () => void;
  /** Sits before the person, such as the playing track. */
  readonly trailing?: ReactNode;
}

function NavTab({
  label,
  active,
  onPress,
}: {
  readonly label: string;
  readonly active: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTvTheme();
  const { focused, scale, focusProps } = useFocusLift(1.04);

  return (
    <Pressable
      accessibilityRole="tab"
      accessibilityLabel={label}
      accessibilityState={{ selected: active }}
      onPress={onPress}
      {...focusProps}
    >
      <Animated.View
        style={[styles.tab, focused ? styles.filled : undefined, { transform: [{ scale }] }]}
      >
        <Text
          style={[
            TYPE.row,
            { color: focused ? FOCUS_INK : active ? theme.text : theme.textSubtle },
          ]}
        >
          {label}
        </Text>
        {active && !focused ? (
          <View style={[styles.mark, { backgroundColor: theme.accent }]} />
        ) : null}
      </Animated.View>
    </Pressable>
  );
}

function NavPerson({
  username,
  onPress,
}: {
  readonly username: string;
  readonly onPress: () => void;
}) {
  const { scale, focusProps } = useFocusLift(1.2);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Settings for ${username}`}
      onPress={onPress}
      {...focusProps}
    >
      <Animated.View style={{ transform: [{ scale }] }}>
        <PersonCube name={username} size={68} />
      </Animated.View>
    </Pressable>
  );
}

/** The product's cube, its main screens, and the person signed in. Lies over the screen below it. */
export function TvTopNav<Id extends string>({
  tabs,
  activeId,
  onSelect,
  username,
  onOpenSettings,
  trailing,
}: TvTopNavProps<Id>) {
  return (
    <TVFocusGuideView autoFocus style={styles.nav}>
      <View style={styles.tabs}>
        <ProductCube size={68} />
        <View style={styles.tabRow}>
          {tabs.map((tab) => (
            <NavTab
              key={tab.id}
              label={tab.label}
              active={tab.id === activeId}
              onPress={() => onSelect(tab.id)}
            />
          ))}
        </View>
      </View>
      <View style={styles.trailing}>
        {trailing}
        <NavPerson username={username} onPress={onOpenSettings} />
      </View>
    </TVFocusGuideView>
  );
}

const styles = StyleSheet.create({
  nav: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    zIndex: 20,
    height: TV_NAV_HEIGHT,
    paddingTop: 28,
    paddingHorizontal: TV_MARGIN_X,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  tabs: {
    flexDirection: "row",
    alignItems: "center",
    gap: 24,
  },
  tabRow: {
    flexDirection: "row",
  },
  tab: {
    height: 64,
    paddingHorizontal: 24,
    borderRadius: 32,
    justifyContent: "center",
  },
  mark: {
    position: "absolute",
    left: 24,
    right: 24,
    bottom: 5,
    height: 3,
  },
  filled: {
    backgroundColor: FOCUS_FILL,
  },
  trailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: 40,
  },
});
