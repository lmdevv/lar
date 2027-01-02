import { useEffect, useImperativeHandle, useLayoutEffect, useRef } from "react";
import type { ReactNode, Ref } from "react";
import { ScrollView } from "react-native";
import type { NativeScrollEvent, NativeSyntheticEvent, ScrollViewInstance } from "react-native";

import { headingBy } from "./strip";
import type { Heading, Strip } from "./strip";

/** The room between two photos while one is swiped to the other. */
const GAP = 24;

/** How long after its last movement the scroll view is at rest. iOS says nothing of some ends. */
const STILL_MS = 120;

/** The least two jumps to one place differ by, so the scroll view goes there each time. */
const AGAIN = 0.01;

/** From the start of a page to the start of the next one. */
export const stepOf = (width: number): number => width + GAP;

/** What the viewer does to its pages. */
export interface PagerHandle {
  /** Turns that many pages on, or back below 0, from where it is already on its way to. */
  readonly turnBy: (by: number, isAnimated: boolean) => void;
}

/**
 * The scroll view the photos are side by side in, a page each. iOS moves it, and this says which
 * page is in the middle, and when it starts to move and comes to rest.
 */
export function Pager({
  strip,
  width,
  canTurn,
  onHold,
  onMove,
  onRest,
  children,
  ref,
}: {
  readonly strip: Strip;
  readonly width: number;
  readonly canTurn: boolean;
  /** Hears how many slots along the pages stand as a finger takes hold of them. */
  readonly onHold: (at: number) => void;
  /** Hears the slot in the middle with each movement. */
  readonly onMove: (slot: number) => void;
  readonly onRest: () => void;
  readonly children: ReactNode;
  readonly ref: Ref<PagerHandle>;
}) {
  const scroller = useRef<ScrollViewInstance>(null);
  const still = useRef<ReturnType<typeof setTimeout>>(undefined);
  const isHeld = useRef(false);
  /** Whether it was sent to a place and has not been heard from there. */
  const isSent = useRef(false);
  /** Where it is. */
  const offset = useRef(strip.sentTo * stepOf(width));
  /** Whether it was brought back to a page since a finger last had it. */
  const isBroughtBack = useRef(false);
  /** Where keys are taking it; null while it rests or a finger has it. */
  const heading = useRef<Heading | null>(null);
  const step = stepOf(width);

  useImperativeHandle(ref, () => ({
    turnBy: (by, isAnimated) => {
      const next = headingBy(strip, heading.current, by);

      if (next === null) return;

      heading.current = next;
      isSent.current = false;
      scroller.current?.scrollTo({ x: next.slot * step, y: 0, animated: isAnimated });
    },
  }));

  useLayoutEffect(() => {
    isSent.current = strip.jumps > 0;
  }, [strip.jumps]);

  // As it is once the scroll view rests, which is some renders after the last movement.
  const rest = useRef(onRest);
  const page = useRef(0);

  useLayoutEffect(() => {
    rest.current = onRest;
    page.current = strip.seen * step;
  }, [onRest, strip.seen, step]);

  const stop = (): void => {
    heading.current = null;

    // iOS leaves the pages between two photos when something else ends the drag, as a call does.
    if (!isBroughtBack.current && Math.abs(offset.current - page.current) >= 1) {
      isBroughtBack.current = true;
      scroller.current?.scrollTo({ x: page.current, y: 0, animated: true });
      restSoon();

      return;
    }

    isBroughtBack.current = false;
    rest.current();
  };

  const restSoon = (): void => {
    clearTimeout(still.current);

    if (!isHeld.current) still.current = setTimeout(stop, STILL_MS);
  };

  useEffect(() => () => clearTimeout(still.current), []);

  const onScroll = ({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>): void => {
    const { x } = nativeEvent.contentOffset;
    const slot = Math.min(strip.slots - 1, Math.max(0, Math.round(x / step)));

    const isThere = Math.abs(x - strip.sentTo * step) < 1;

    // What it says until it is there is of the place it left.
    if (isSent.current && !isThere) return;

    isSent.current = false;
    offset.current = x;

    // Where a jump sent it is where it already is.
    if (slot === strip.seen && Math.abs(x - slot * step) < 1 && !isHeld.current) {
      restSoon();

      return;
    }

    onMove(slot);
    restSoon();
  };

  return (
    <ScrollView
      ref={scroller}
      horizontal
      pagingEnabled
      scrollEnabled={canTurn}
      showsHorizontalScrollIndicator={false}
      contentInsetAdjustmentBehavior="never"
      scrollsToTop={false}
      scrollEventThrottle={16}
      onScroll={onScroll}
      onScrollBeginDrag={({ nativeEvent }) => {
        isHeld.current = true;
        isBroughtBack.current = false;
        heading.current = null;
        isSent.current = false;
        clearTimeout(still.current);
        offset.current = nativeEvent.contentOffset.x;
        onHold(offset.current / step);
      }}
      onScrollEndDrag={({ nativeEvent }) => {
        isHeld.current = false;
        offset.current = nativeEvent.contentOffset.x;
        restSoon();
      }}
      contentOffset={{ x: strip.sentTo * step + (strip.jumps % 2) * AGAIN, y: 0 }}
      contentContainerStyle={{ width: strip.slots * step }}
      style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: step }}
    >
      {children}
    </ScrollView>
  );
}
