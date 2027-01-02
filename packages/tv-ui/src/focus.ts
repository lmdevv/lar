/**
 * The lift every focusable element shares, so focus moves with one motion across both apps.
 */
import { useEffect, useRef, useState } from "react";
import { Animated } from "react-native";

/** What a focusable element spreads and reads to show focus. */
export interface FocusLift {
  readonly focused: boolean;
  /** Runs 0 to 1 as focus arrives. */
  readonly progress: Animated.Value;
  /** Runs 1 to the lift's own scale as focus arrives. */
  readonly scale: Animated.AnimatedInterpolation<number>;
  /** Props for the element's `Pressable`. */
  readonly focusProps: {
    readonly hasTVPreferredFocus: boolean;
    readonly onFocus: () => void;
    readonly onBlur: () => void;
  };
}

/** What else an element does with focus. */
export interface FocusLiftOptions {
  /** Takes focus once the element is on screen. */
  readonly preferred?: boolean | undefined;
  readonly onFocus?: (() => void) | undefined;
  readonly onBlur?: (() => void) | undefined;
}

/**
 * Tracks focus on one element and springs its scale to `to` while it holds focus.
 *
 * A preferred element asks for focus a frame after it mounts. tvOS drops the request of a view that
 * joins a screen where something else already has focus, unless that view is laid out first.
 */
export const useFocusLift = (
  to: number,
  { preferred = false, onFocus, onBlur }: FocusLiftOptions = {},
): FocusLift => {
  const [focused, setFocused] = useState(false);
  const [mounted, setMounted] = useState(false);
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

  useEffect(() => {
    const frame = requestAnimationFrame(() => setMounted(true));

    return () => cancelAnimationFrame(frame);
  }, []);

  return {
    focused,
    progress,
    scale: progress.interpolate({ inputRange: [0, 1], outputRange: [1, to] }),
    focusProps: {
      hasTVPreferredFocus: preferred && mounted,
      onFocus: () => {
        setFocused(true);
        onFocus?.();
      },
      onBlur: () => {
        setFocused(false);
        onBlur?.();
      },
    },
  };
};
