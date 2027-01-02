/**
 * The composition an app's main screens share: what holds focus, billed large, over the shelves it
 * comes from.
 */
import { Image } from "expo-image";
import { useEffect, useRef } from "react";
import type { ReactNode } from "react";
import { Animated, StyleSheet, Text, View } from "react-native";

import { TV_MARGIN_X } from "./layout";
import { useTvTheme } from "./theme";
import { TYPE } from "./type";

const STAGE_HEIGHT = 560;

/** The longest name that fits one line at the largest size. */
const HERO_NAME_LENGTH = 18;

/** Props for `Stage`. */
export interface StageProps {
  /** Where the shelves begin, from the top of the screen. */
  readonly height?: number | undefined;
  /** Art behind the billing, which fills the screen. */
  readonly backdrop?: ReactNode;
  /** What the stage is about, resting on its floor. */
  readonly children: ReactNode;
  /** The shelves below, which scroll beneath the stage. */
  readonly shelves: ReactNode;
}

/** A billing over its artwork, with shelves beneath it. */
export function Stage({ height = STAGE_HEIGHT, backdrop, children, shelves }: StageProps) {
  return (
    <View style={styles.root}>
      {backdrop}
      <View style={[styles.stage, { height }]}>{children}</View>
      <View style={styles.shelves}>{shelves}</View>
    </View>
  );
}

/** Props for `StageBilling`. */
export interface StageBillingProps {
  readonly name: string;
  /** The title's own lettering, drawn in place of its name. */
  readonly logoUrl?: string | undefined;
  readonly facts: string;
  /** A line or paragraph under the facts. */
  readonly detail?: string | undefined;
  readonly detailLines?: number | undefined;
  /** Moves the words down, into the place of actions that are out of sight. */
  readonly settle?: number | undefined;
}

/** A name, its facts, and a line or paragraph about it. */
export function StageBilling({
  name,
  logoUrl,
  facts,
  detail,
  detailLines = 1,
  settle = 0,
}: StageBillingProps) {
  const theme = useTvTheme();
  const offset = useRef(new Animated.Value(settle)).current;

  useEffect(() => {
    // Actions show at once, so the words are out of their way at once.
    if (settle === 0) {
      offset.setValue(0);

      return undefined;
    }

    const spring = Animated.spring(offset, {
      toValue: settle,
      stiffness: 220,
      damping: 28,
      mass: 1,
      useNativeDriver: true,
    });

    spring.start();

    return () => spring.stop();
  }, [offset, settle]);

  return (
    <Animated.View style={[styles.words, { transform: [{ translateY: offset }] }]}>
      {logoUrl === undefined ? (
        <Text
          style={[name.length > HERO_NAME_LENGTH ? TYPE.title : TYPE.hero, { color: theme.text }]}
          numberOfLines={2}
          adjustsFontSizeToFit
          minimumFontScale={0.7}
        >
          {name}
        </Text>
      ) : (
        <Image
          accessibilityLabel={name}
          source={{ uri: logoUrl }}
          style={styles.logo}
          contentFit="contain"
          contentPosition="left bottom"
        />
      )}
      {facts === "" ? null : (
        <Text style={[TYPE.meta, styles.facts, { color: theme.text }]} numberOfLines={1}>
          {facts}
        </Text>
      )}
      {detail === undefined || detail === "" ? null : (
        <Text
          style={[TYPE.body, styles.detail, { color: theme.textMuted }]}
          numberOfLines={detailLines}
        >
          {detail}
        </Text>
      )}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  stage: {
    paddingHorizontal: TV_MARGIN_X,
    paddingBottom: 38,
    justifyContent: "flex-end",
  },
  shelves: {
    flex: 1,
    overflow: "hidden",
  },
  words: {
    width: 800,
  },
  logo: {
    width: 620,
    height: 140,
  },
  facts: {
    marginTop: 18,
  },
  detail: {
    marginTop: 10,
  },
});
