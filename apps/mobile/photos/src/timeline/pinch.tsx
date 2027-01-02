import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import { StyleSheet } from "react-native";
import {
  GestureStateManager,
  State,
  useManualGesture,
  useNativeGesture,
  useSimultaneousGestures,
} from "react-native-gesture-handler";
import type { ComposedGesture, GestureTouchEvent } from "react-native-gesture-handler";
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import type { SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";

import { nearestTo, sizeUnder } from "./density";
import { handAfter, middleOf, scaleOf } from "./fingers";
import type { Finger, Hand } from "./fingers";
import type { Pinched } from "./view";

/** Where the fingers were on a grid as it came during a pinch, and which pinch that was. */
export interface Pivot extends Pinched {
  readonly pinch: number;
}

const SETTLE_MS = 220;

const styles = StyleSheet.create({ grid: { position: "absolute", top: 0, left: 0 } });

/** A pinch as the grid shows it, on the UI thread. */
export interface Pinch {
  /** How many times as large as `from` columns make them the fingers have the photos. */
  readonly scale: SharedValue<number>;
  readonly from: SharedValue<number>;
  /** The width of the grid it began on. */
  readonly width: SharedValue<number>;
  /** Goes up with each pinch. */
  readonly count: SharedValue<number>;
  /** Where on the timeline the fingers came down, which stays there as the photos grow. */
  readonly x: SharedValue<number>;
  readonly y: SharedValue<number>;
}

/** The gesture to give the scroll view, and the pinch to give its grid. */
interface FollowedPinch {
  readonly gesture: ComposedGesture;
  readonly pinch: Pinch;
}

/**
 * Follows a pinch of the grid. The photos grow and shrink with the fingers, and the grid itself
 * changes to another number of columns once those fit the photos' size better.
 *
 * The fingers are judged by `fingers.ts` and not by iOS, whose own pinch takes any two fingers whose
 * distance changes, and none once one of them scrolls. The view scrolls with the fingers all along:
 * what they pinch stays under them, and the one that stays down after goes on scrolling.
 *
 * @param columns - How many columns the grid has now.
 * @param width - How wide it is.
 * @param steps - How many it can have.
 * @param offset - Where the scroll view is.
 * @param onColumns - Told to change them, and where the fingers are.
 */
export const usePinch = ({
  columns,
  width,
  steps,
  offset,
  onColumns,
}: {
  readonly columns: number;
  readonly width: number;
  readonly steps: ReadonlyArray<number>;
  readonly offset: SharedValue<number>;
  readonly onColumns: (columns: number, at: Pinched, pinch: number) => void;
}): FollowedPinch => {
  const scale = useSharedValue(1);
  const from = useSharedValue(columns);
  const on = useSharedValue(width);
  const count = useSharedValue(0);
  const x = useSharedValue(0);
  const y = useSharedValue(0);
  /** The columns the grid was last told to have. */
  const told = useSharedValue(columns);
  const hand = useSharedValue<Hand | null>(null);
  const scrolling = useNativeGesture();

  const pinch = useMemo(
    () => ({ scale, from, width: on, count, x, y }),
    [scale, from, on, count, x, y],
  );

  const tell = (next: number, atX: number, atY: number, by: number): void =>
    onColumns(next, { x: atX, y: atY }, by);

  const follow = (fingers: ReadonlyArray<Finger>, gesture: number): void => {
    "worklet";

    const was = hand.get();
    const wasPinching = was !== null && was.pair !== null && was.pair.apart !== null;
    // A pinch is one of the columns it began with. So it ends as the device turns, and begins anew.
    const isTurned = wasPinching && on.get() !== width;
    const next = isTurned ? null : handAfter(was, fingers, performance.now());

    hand.set(next);

    const now = next?.pair ?? null;

    if (now === null || now.apart === null) {
      // The fingers let go of it, so the photos come to rest at the size they have in the grid.
      if (wasPinching) {
        scale.set(withTiming(from.get() / told.get(), { duration: SETTLE_MS }));
      }

      return;
    }

    const middle = middleOf(now);

    if (!wasPinching) {
      GestureStateManager.activate(gesture);
      from.set(columns);
      on.set(width);
      told.set(columns);
      x.set(middle.x);
      y.set(offset.get() + middle.y);
      count.set(count.get() + 1);
    }

    scale.set(scaleOf(now));

    const fitting = nearestTo(steps, from.get() / scaleOf(now));

    if (fitting === told.get()) return;

    told.set(fitting);
    scheduleOnRN(tell, fitting, middle.x, middle.y, count.get());
  };

  const left = ({ allTouches, changedTouches, handlerTag, state }: GestureTouchEvent): void => {
    "worklet";

    // All of them still has those that just left.
    const fingers = allTouches.filter(({ id }) => changedTouches.every((one) => one.id !== id));

    follow(fingers, handlerTag);

    if (fingers.length > 0) return;

    if (state === State.ACTIVE) GestureStateManager.deactivate(handlerTag);
    else GestureStateManager.fail(handlerTag);
  };

  const pinching = useManualGesture({
    onTouchesDown: ({ allTouches, handlerTag }) => {
      "worklet";
      follow(allTouches, handlerTag);
    },
    onTouchesMove: ({ allTouches, handlerTag }) => {
      "worklet";
      follow(allTouches, handlerTag);
    },
    onTouchesUp: left,
    onTouchesCancel: left,
  });

  return { gesture: useSimultaneousGestures(pinching, scrolling), pinch };
};

/**
 * A grid of one number of columns, as large as the fingers have it. A grid that takes the place of
 * another during a pinch comes with its photos at the size those of the other one had. Key it by its
 * columns.
 *
 * @param pivot - Where on this grid the fingers are, if it comes during a pinch.
 */
export function PinchedGrid({
  pinch,
  columns,
  width,
  height,
  pivot,
  children,
}: {
  readonly pinch: Pinch;
  readonly columns: number;
  readonly width: number;
  readonly height: number;
  readonly pivot: Pivot | null;
  readonly children: ReactNode;
}) {
  const isStill = useReducedMotion();

  // The pinch it came with. Any later one says itself where its fingers are.
  const [born] = useState(pivot);

  const style = useAnimatedStyle(() => {
    const own = born !== null && born.pinch === pinch.count.get() ? born : null;
    const x = own?.x ?? pinch.x.get();
    const y = own?.y ?? pinch.y.get();
    const { scale, from, width: on } = pinch;

    const size = isStill
      ? 1
      : sizeUnder({ scale: scale.get(), from: from.get(), width: on.get() }, columns, width);

    return {
      transform: [
        { translateX: (1 - size) * (x - width / 2) },
        { translateY: (1 - size) * (y - height / 2) },
        { scale: size },
      ],
    };
  });

  return <Animated.View style={[styles.grid, { width, height }, style]}>{children}</Animated.View>;
}
