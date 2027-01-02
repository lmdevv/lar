import { LoadingCube } from "@lar-media/tv-ui/cube";
import { TvIcon } from "@lar-media/tv-ui/icons";
import { FOCUS_FILL, FOCUS_INK, FOCUS_INK_MUTED, useTvTheme } from "@lar-media/tv-ui/theme";
import { TYPE } from "@lar-media/tv-ui/type";
import { Image } from "expo-image";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Animated, Pressable, StyleSheet, Text, View } from "react-native";

const HomeAmbientContext = createContext<(url: string | undefined) => void>(() => undefined);

/** Props for `HomeAmbientProvider`. */
export interface HomeAmbientProviderProps {
  readonly onChange: (url: string | undefined) => void;
  readonly children: ReactNode;
}

/** Shares the Home tab's focused cover URL with the tab shell's ambient backdrop. */
export function HomeAmbientProvider({ onChange, children }: HomeAmbientProviderProps) {
  return <HomeAmbientContext.Provider value={onChange}>{children}</HomeAmbientContext.Provider>;
}

/** Updates the ambient backdrop URL controlled by the Home tab. */
export const useSetHomeAmbient = (): ((url: string | undefined) => void) =>
  useContext(HomeAmbientContext);

/** Props for `NavNowPlaying`. */
export interface NavNowPlayingProps {
  readonly title: string;
  readonly artist: string;
  readonly artUrl: string | null;
  /** Shows a cube whose faces light in turn while the song plays. */
  readonly playing: boolean;
  readonly onPress: () => void;
}

/** Bare playing-track control for the top nav, turning solid white only on focus. */
export function NavNowPlaying({ title, artist, artUrl, playing, onPress }: NavNowPlayingProps) {
  const theme = useTvTheme();
  const [focused, setFocused] = useState(false);
  const progress = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const spring = Animated.spring(progress, {
      toValue: focused ? 1 : 0,
      stiffness: 320,
      damping: 30,
      mass: 1,
      useNativeDriver: true,
    });

    spring.start();

    return () => spring.stop();
  }, [focused, progress]);

  const scale = progress.interpolate({ inputRange: [0, 1], outputRange: [1, 1.04] });
  const titleColor = focused ? FOCUS_INK : theme.text;
  const artistColor = focused ? FOCUS_INK_MUTED : theme.textSubtle;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Now playing: ${title} by ${artist}`}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onPress={onPress}
    >
      <Animated.View
        style={[styles.wrap, focused ? styles.filled : undefined, { transform: [{ scale }] }]}
      >
        <View style={[styles.art, { backgroundColor: theme.surface }]}>
          {artUrl === null ? (
            <TvIcon name="music" color={focused ? FOCUS_INK_MUTED : theme.textSubtle} size={28} />
          ) : (
            <Image source={{ uri: artUrl }} style={styles.artImage} contentFit="cover" />
          )}
        </View>
        <View style={styles.meta}>
          <Text style={[TYPE.caption, { color: titleColor }]} numberOfLines={1}>
            {title}
          </Text>
          <Text style={[TYPE.caption, { color: artistColor }]} numberOfLines={1}>
            {artist}
          </Text>
        </View>
        {playing ? <LoadingCube size={26} label="Playing" /> : null}
      </Animated.View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  wrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    maxWidth: 360,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 12,
  },
  filled: {
    backgroundColor: FOCUS_FILL,
    shadowColor: "#000000",
    shadowOpacity: 0.45,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 12 },
  },
  art: {
    width: 60,
    height: 60,
    borderRadius: 6,
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
  },
  artImage: {
    width: 60,
    height: 60,
  },
  meta: {
    flexShrink: 1,
  },
});
