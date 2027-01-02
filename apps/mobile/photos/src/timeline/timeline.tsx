import { blocksBetween } from "@lar-media/photos-core/places";
import type { Place } from "@lar-media/photos-core/places";
import type { ShownPhotos } from "@lar-media/photos-core/photo-list";
import type { MonthBucket, Tile, Want } from "@lar-media/photos-core/tile";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { View, useWindowDimensions } from "react-native";
import type { NativeScrollEvent } from "react-native";
import { GestureDetector, useSimultaneousGestures } from "react-native-gesture-handler";
import Animated, { useAnimatedScrollHandler, useSharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";

import { readValue, writeValue } from "@/lib/secure-storage";
import type { PhotoGrid } from "@/viewer/open-photo";

import { DateScrubber } from "./date-scrubber";
import { DENSITIES, columnsAt, densityFrom } from "./density";
import type { Density } from "./density";
import { STILL_MS, contentWidthOf, followScroll } from "./follow-scroll";
import { makeGate } from "./gate";
import { runBetween, wantsBetween } from "./grid";
import { Month, headingAt } from "./month";
import { PinchedGrid, usePinch } from "./pinch";
import type { Pivot } from "./pinch";
import { useBars } from "./use-bars";
import { usePresses } from "./use-presses";
import { nextView } from "./view";
import type { Given, Pinched } from "./view";

const DENSITY = "timeline.density";

/** How long a drag of the date scrubber rests on a month before its photos load. */
const REST_MS = 120;

/** From how many screens per second on the photos go by too fast to load their pictures. */
const TOO_FAST = 3;

/** How far past the drawn photos the months are there with their squares, in screens. */
const SQUARES = 3;

/** How far past the drawn photos what they show is loaded, in screens. */
const LOADED = 1;

/** The second view of the scroll view's content, which it goes along with. */
const WITH_SHIFT = { minIndexForVisible: 1 } as const;

const readDensity = (): Density => densityFrom(readValue(DENSITY));

/**
 * Where the scroll view is, and how wide its content is there, on the UI thread: by the width a place
 * is known to be of one grid and not of the one before it.
 *
 * @param onScroll - Told the same of each scroll on the JS thread, in order.
 */
const useScrolled = (onScroll: (y: number, contentWidth: number) => void) => {
  const offset = useSharedValue(0);
  const across = useSharedValue(0);

  const follow = ({ contentOffset, contentSize }: NativeScrollEvent): void => {
    "worklet";
    offset.set(contentOffset.y);
    across.set(contentSize.width);
  };

  const onScrolled = useAnimatedScrollHandler({
    onScroll: (event) => {
      "worklet";
      follow(event);
      scheduleOnRN(onScroll, event.contentOffset.y, event.contentSize.width);
    },
    onEndDrag: follow,
    onMomentumEnd: follow,
  });

  return { offset, across, onScrolled };
};

/** Tells the list what is needed, once the person rests on it while they drag the scrubber. */
const useWants = (
  wants: ReadonlyArray<Want>,
  isDragging: boolean,
  onWant: (wants: ReadonlyArray<Want>) => void,
): void => {
  const say = useEffectEvent(() => onWant(wants));
  const wanted = JSON.stringify(wants);

  useEffect(() => {
    if (!isDragging) {
      say();

      return undefined;
    }

    const timer = setTimeout(() => say(), REST_MS);

    return () => clearTimeout(timer);
  }, [wanted, isDragging]);
};

/**
 * A person's photos by date, newest first: months over a square grid, edge to edge. Only the
 * photos around the screen are there; the months' counts alone say where every other one is.
 *
 * @param scrollsToTop - Whether a tap on the status bar takes it to its top.
 * @param onWant - Told which photos it needs from now on.
 * @param onOpen - Told which photo the person pressed, and how to find it in the grid.
 */
export function Timeline({
  months,
  tiles,
  scrollsToTop,
  onWant,
  onOpen,
}: {
  readonly months: ReadonlyArray<MonthBucket>;
  readonly tiles: ShownPhotos["tiles"];
  readonly scrollsToTop: boolean;
  readonly onWant: (wants: ReadonlyArray<Want>) => void;
  readonly onOpen: (tile: Tile, grid: PhotoGrid) => void;
}) {
  const [room, setRoom] = useState({ width: 0, height: 0 });
  const [density, setDensity] = useState(readDensity);
  const [pivot, setPivot] = useState<Pivot | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [gate] = useState(makeGate);
  const [view, tell] = useReducer(nextView, null);
  const [scroll] = useState(followScroll);
  const { bar, foot } = useBars();
  const { fontScale } = useWindowDimensions();
  const { width, height } = room;
  const heading = headingAt(fontScale);
  const columns = columnsAt(width, density);

  const given = useMemo<Given>(
    () => ({ months, tiles, ruling: { width, columns, heading }, height, bar, foot }),
    [months, tiles, width, columns, heading, height, bar, foot],
  );

  useLayoutEffect(() => {
    if (view !== null) scroll.show(view);
  }, [view, scroll]);

  useLayoutEffect(() => tell({ kind: "changed", given, seen: scroll.seen() }), [given, scroll]);

  const changeColumns = (next: number, pinched: Pinched, pinch: number): void => {
    const step = DENSITIES.find((each) => columnsAt(width, each) === next);

    if (step === undefined) return;

    const ruling = { ...given.ruling, columns: next };

    tell({ kind: "changed", given: { ...given, ruling }, seen: scroll.seen(), pinched });
    setPivot({ ...pinched, pinch });
    setDensity(step);
    writeValue(DENSITY, String(step));
  };

  const presses = usePresses({ view, seen: scroll.seen, tell, onOpen });

  const still = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => () => clearTimeout(still.current), []);

  const scrolledTo = (y: number, contentWidth: number): void => {
    presses.moved();

    const speed = scroll.read({ y, width: contentWidth, when: performance.now() });

    if (speed === null) return;

    gate.set(Math.abs(speed) < TOO_FAST * height);
    clearTimeout(still.current);
    still.current = setTimeout(() => gate.set(true), STILL_MS);
    tell({ kind: "scrolled", seen: scroll.seen(), speed });
  };

  const { offset, across, onScrolled } = useScrolled(scrolledTo);

  const { gesture, pinch } = usePinch({
    columns,
    width,
    steps: DENSITIES.map((step) => columnsAt(width, step)),
    offset,
    onColumns: changeColumns,
  });

  const gestures = useSimultaneousGestures(gesture, presses.gesture);

  const jump = (place: Place): void => {
    clearTimeout(still.current);

    gate.set(!isDragging);

    if (isDragging) still.current = setTimeout(() => gate.set(true), REST_MS);

    tell({ kind: "jumped", place, seen: scroll.seen() });
  };

  const drag = (on: boolean): void => {
    setIsDragging(on);

    if (!on) gate.set(true);
  };

  const wants = useMemo(() => {
    if (view === null) return [];

    const { grid, band } = view;
    const ahead = LOADED * view.given.height;

    return wantsBetween(grid, band.from - ahead, band.to + ahead);
  }, [view]);

  useWants(wants, isDragging, onWant);

  const drawn = useMemo(() => {
    if (view === null) return [];

    const { grid, band, top } = view;
    const past = SQUARES * view.given.height;

    return blocksBetween(grid, band.from - past, band.to + past).map((block) => ({
      block,
      run: runBetween(block, grid.ruling, band.from, band.to),
      onScreen: runBetween(block, grid.ruling, top, top + view.given.height),
    }));
  }, [view]);

  return (
    <>
      <GestureDetector gesture={gestures}>
        <Animated.ScrollView
          onLayout={({ nativeEvent: { layout } }) =>
            setRoom({ width: layout.width, height: layout.height })
          }
          onScroll={onScrolled}
          onScrollBeginDrag={() => tell({ kind: "taken" })}
          onScrollToTop={() => tell({ kind: "taken" })}
          scrollsToTop={scrollsToTop}
          scrollEventThrottle={16}
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}
          maintainVisibleContentPosition={WITH_SHIFT}
          {...(view === null || view.sentTo === null
            ? {}
            : { contentOffset: { x: 0, y: view.sentTo } })}
          contentContainerStyle={{
            height: view?.grid.height ?? 0,
            width: view === null ? 0 : contentWidthOf(view),
          }}
          className="flex-1 bg-bg"
        >
          {view === null ? null : (
            <>
              <PinchedGrid
                key={view.grid.ruling.columns}
                pinch={pinch}
                columns={view.grid.ruling.columns}
                width={view.grid.ruling.width}
                height={view.grid.height}
                pivot={pivot === null ? null : { ...pivot, y: view.top + pivot.y }}
              >
                {drawn.map(({ block, run, onScreen }) => (
                  <Month
                    key={block.month}
                    block={block}
                    ruling={view.grid.ruling}
                    start={run.start}
                    end={run.end}
                    seenFrom={onScreen.start}
                    seenTo={onScreen.end}
                    gate={gate}
                    onOpen={presses.open}
                  />
                ))}
              </PinchedGrid>
              <View
                // Another view after each jump, so the scroll view goes where the jump sends it and
                // not along with its content as well.
                key={`shift-${view.jumps}`}
                ref={presses.mark}
                collapsable={false}
                pointerEvents="none"
                accessibilityElementsHidden
                className="absolute left-0 h-px w-px"
                style={{ top: view.shift }}
              />
            </>
          )}
        </Animated.ScrollView>
      </GestureDetector>
      {view === null ? null : (
        <DateScrubber view={view} offset={offset} across={across} onJump={jump} onDrag={drag} />
      )}
    </>
  );
}
