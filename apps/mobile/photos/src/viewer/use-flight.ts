import type { Size } from "@lar-media/photos-core/frame";
import type { Tile } from "@lar-media/photos-core/tile";
import { useEffect, useEffectEvent, useState } from "react";
import { usePanGesture } from "react-native-gesture-handler";
import {
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import type { SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";

import { pulledBy, pulledRect } from "./flight";
import type { Rect } from "./flight";
import type { Place } from "./open-photo";

/** The person asked for less motion or not; that is decided here and not by the animation. */
const ALWAYS = { reduceMotion: ReduceMotion.Never } as const;

/** Sets off as gently as iOS's own spring, so the first frames show where the photo is from. */
const FLY = Easing.bezier(0.3, 0.2, 0.1, 1);

const GROW = { duration: 340, easing: FLY, ...ALWAYS } as const;

const SHRINK = { duration: 300, easing: FLY, ...ALWAYS } as const;

export const FADE = { duration: 180, ...ALWAYS } as const;

/** How far down a photo is pulled to close it, or how fast, in points and points per second. */
const CLOSE_PULL = 110;

const CLOSE_SPEED = 800;

/** How far a finger goes before it pulls a photo down, or swipes instead. */
export const DRIFT = 12;

/** How much of its dark the screen loses for a photo pulled all the way. */
const LIGHTENS = 1.5;

/** The photo on its way in or out, or at rest under the pages that show it. */
export interface Flight {
  readonly tile: Tile;
  readonly whole: Rect;
  readonly square: Rect | null;
}

/** The photo as it is now: where it is on the screen, and its square in the grid under that. */
interface Now {
  readonly tile: Tile;
  /** Where the page has it, without what it is pulled by. */
  readonly rect: () => Rect;
  /** Its square; null when it has none in sight. */
  readonly place: () => Place | null;
}

/**
 * The way of the open photo out of its square in the grid, and back into the square of the photo
 * that is open by then. A finger that pulls the photo down takes it there too.
 *
 * @param begin - The photo that was pressed, and where its square was.
 * @param now - The photo that is open now.
 * @param isStill - Whether the person asked for less motion, so it fades instead.
 * @param canPull - Whether a finger may pull the photo down.
 * @param onClosed - Hears that it is away.
 */
export const useFlight = ({
  begin: { tile, whole, place },
  now,
  frame,
  isStill,
  canPull,
  onClosed,
}: {
  readonly begin: Pick<Flight, "tile" | "whole"> & { readonly place: Place | null };
  readonly now: Now;
  readonly frame: Size;
  readonly isStill: boolean;
  readonly canPull: boolean;
  readonly onClosed: () => void;
}) => {
  const { height } = frame;
  const [phase, setPhase] = useState<"opening" | "open" | "closing">("opening");
  const isOpen = phase === "open";
  const [hole, setHole] = useState(place);
  /** Whether a finger has the photo down, which may close it yet. */
  const [isPulled, setIsPulled] = useState(false);
  const [flight, setFlight] = useState<Flight>({ tile, whole, square: place?.square ?? null });

  const mayFly = (one: Flight): boolean => !isStill && one.square !== null && one.whole.width > 0;

  const [flies] = useState(() => mayFly(flight));
  const progress = useSharedValue(0);
  const landed = useSharedValue(flies ? 0 : 1);
  const dark = useSharedValue(flies ? 0 : 1);
  const all = useSharedValue(flies ? 1 : 0);
  const pullX = useSharedValue(0);
  const pullY = useSharedValue(0);

  const land = (): void => setPhase("open");

  const open = useEffectEvent(() => {
    if (flies) {
      dark.set(withTiming(1, GROW));
      progress.set(
        withTiming(1, GROW, () => {
          landed.set(1);
          scheduleOnRN(land);
        }),
      );
    } else {
      progress.set(1);
      all.set(withTiming(1, FADE, () => scheduleOnRN(land)));
    }
  });

  useEffect(() => open(), []);

  const leave = useEffectEvent(() => {
    if (mayFly(flight)) {
      landed.set(0);
      dark.set(withTiming(0, SHRINK));
      progress.set(withTiming(0, SHRINK, () => scheduleOnRN(onClosed)));
    } else {
      all.set(withTiming(0, FADE, () => scheduleOnRN(onClosed)));
    }
  });

  useEffect(() => {
    if (phase === "closing") leave();
  }, [phase]);

  const close = (): void => {
    if (!isOpen) return;

    const pull = pulledBy(pullX.get(), pullY.get(), height);
    const spot = now.place();

    setHole(spot);
    setFlight({
      tile: now.tile,
      whole: pulledRect(now.rect(), pull, frame),
      square: spot?.square ?? null,
    });
    setPhase("closing");
  };

  const startPull = (): void => {
    setHole(now.place());
    setIsPulled(true);
  };

  const endPull = (): void => setIsPulled(false);

  const pull = usePanGesture({
    enabled: isOpen && canPull,
    maxPointers: 1,
    activeOffsetY: DRIFT,
    failOffsetY: -DRIFT,
    failOffsetX: [-DRIFT, DRIFT],
    onActivate: () => {
      "worklet";
      scheduleOnRN(startPull);
    },
    onUpdate: ({ translationX, translationY }) => {
      "worklet";
      pullX.set(translationX);
      pullY.set(translationY - DRIFT);
    },
    onDeactivate: ({ velocityY }) => {
      "worklet";
      const isFar = pullY.get() > CLOSE_PULL && velocityY > -CLOSE_SPEED;

      if (isFar || (velocityY > CLOSE_SPEED && pullY.get() > 0)) {
        scheduleOnRN(close);
      } else {
        scheduleOnRN(endPull);
        pullX.set(withTiming(0, SHRINK));
        pullY.set(withTiming(0, SHRINK));
      }
    },
  });

  const allStyle = useAnimatedStyle(() => ({ opacity: all.get() }));

  const darkStyle = useAnimatedStyle(() => {
    const { scale } = pulledBy(pullX.get(), pullY.get(), height);

    return { opacity: dark.get() * (1 - (1 - scale) * LIGHTENS) };
  });

  const stageStyle = useAnimatedStyle(() => {
    const { x, y, scale } = pulledBy(pullX.get(), pullY.get(), height);

    return {
      opacity: landed.get(),
      transform: [{ translateX: x }, { translateY: y }, { scale }],
    };
  });

  return {
    phase,
    isOpen,
    isPulled,
    /** The empty square the photo is from. */
    hole,
    flight,
    progress,
    landed,
    dark,
    pullY,
    pull,
    close,
    allStyle,
    darkStyle,
    stageStyle,
  };
};

/** How much of the bars is left while the screen gets dark, and while a photo is pulled down. */
export const barsLeft = (dark: SharedValue<number>, pullY: SharedValue<number>): number => {
  "worklet";

  return dark.get() * Math.max(0, 1 - Math.abs(pullY.get()) / CLOSE_PULL);
};
