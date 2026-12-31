import { monthTitle, shortMonth, yearOf } from "@lar-media/photos-core/dates";
import { endOf } from "@lar-media/photos-core/places";
import type { Place } from "@lar-media/photos-core/places";
import { placeAlong, yearMarks } from "@lar-media/photos-core/track";
import * as Haptics from "expo-haptics";
import { ChevronsUpDown } from "lucide-react-native";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import type { AccessibilityActionEvent } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, {
  Extrapolation,
  ReduceMotion,
  interpolate,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withSequence,
  withTiming,
} from "react-native-reanimated";
import type { SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";

import { Text } from "@/components/ui/text";
import { useThemeColor } from "@/lib/theme-color";

import { contentWidthOf, isOfWidth } from "./follow-scroll";
import { monthAt } from "./view";
import type { View as TimelineView } from "./view";
import { reachOf, wayThrough } from "./way";
import type { Way } from "./way";

/** How long the thumb stays after a scroll. */
const LINGER_MS = 2000;

/** A fade moves nothing, so it is the same for a person who asks for less motion. */
const FADE = { duration: 150, reduceMotion: ReduceMotion.Never } as const;

/** Has the thumb go once it was there for a while. */
const goLater = () => {
  "worklet";

  return withDelay(LINGER_MS, withTiming(0, FADE), ReduceMotion.Never);
};

/** The thumb's height, which is all of it a finger has to find. */
const THUMB = 48;

/** The room left over and under the track. */
const MARGIN = 8;

/** The least room between two years. */
const YEAR_ROOM = 30;

/** The index of the last of `starts` that is not after `at`. */
const lastUpTo = (starts: ReadonlyArray<number>, at: number): number => {
  "worklet";

  let low = 0;
  let high = starts.length - 1;

  while (low < high) {
    const middle = Math.ceil((low + high) / 2);

    if ((starts[middle] ?? 0) <= at) low = middle;
    else high = middle - 1;
  }

  return low;
};

const clamp = (value: number): number => {
  "worklet";

  return Math.min(1, Math.max(0, value));
};

interface Scrubbing {
  readonly view: TimelineView;
  /** Where the scroll view is, on the UI thread, and how wide its content is there. */
  readonly offset: SharedValue<number>;
  readonly across: SharedValue<number>;
  /** Goes to a place. */
  readonly onJump: (place: Place) => void;
  /** Told when a drag starts and ends. */
  readonly onDrag: (dragging: boolean) => void;
}

/**
 * The strip at the right edge that stands for the whole timeline: a drag of its thumb goes to any
 * month, and VoiceOver steps through them. The thumb is there while the timeline moves. It goes by
 * the months' counts alone, so it is right before anything is loaded. A timeline that is on the
 * screen as a whole has none.
 */
export function DateScrubber(scrubbing: Scrubbing) {
  const { grid } = scrubbing.view;
  const reach = reachOf(scrubbing.view);
  const way = useMemo(() => wayThrough(grid, reach), [grid, reach]);

  return way === null ? null : <Strip {...scrubbing} way={way} />;
}

function Strip({ view, offset, across, onJump, onDrag, way }: Scrubbing & { readonly way: Way }) {
  const { grid, given } = view;
  const { bar, foot } = given;
  const height = given.height - bar - foot - 2 * MARGIN;
  const room = Math.max(1, height - THUMB);
  const { track, tops, alongs } = way;
  const contentWidth = contentWidthOf(view);
  const names = useMemo(() => grid.blocks.map((block) => block.month), [grid]);
  const years = useMemo(() => yearMarks(track, YEAR_ROOM / room), [track, room]);
  const [month, setMonth] = useState(names[0] ?? "");
  const [isDragging, setIsDragging] = useState(false);
  const year = useRef("");
  const letters = useThemeColor("--color-bg");

  const finger = useSharedValue(0);
  const grabbedAt = useSharedValue(0);
  const dragging = useSharedValue(false);
  const seen = useSharedValue(0);

  /** How far along the track the thumb is. */
  const along = useSharedValue(0);

  // A new grid and the scroll view's place on it do not come in one frame. The content's width says
  // which grid the scroll view is on, and until that is this one the thumb stays where it is.
  useAnimatedReaction(
    () => {
      if (dragging.get()) return finger.get();

      return isOfWidth(across.get(), contentWidth)
        ? interpolate(offset.get() + bar, tops, alongs, Extrapolation.CLAMP)
        : null;
    },
    (at) => {
      if (at !== null) along.set(at);
    },
  );

  const tellMonth = (next: string): void => {
    setMonth(next);

    if (isDragging && yearOf(next) !== year.current) void Haptics.selectionAsync();

    year.current = yearOf(next);
  };

  useAnimatedReaction(
    () => names[along.get() >= 1 ? names.length - 1 : lastUpTo(alongs, along.get())],
    (now, before) => {
      if (now !== undefined && now !== before) scheduleOnRN(tellMonth, now);
    },
  );

  useAnimatedReaction(
    () => offset.get(),
    (now, before) => {
      if (before === null || Math.abs(now - before) < 0.5 || dragging.get()) return;

      // Above the newest photos only the large title comes and goes, as it does at launch.
      if (now <= -bar) return;

      seen.set(withSequence(ReduceMotion.Never, withTiming(1, FADE), goLater()));
    },
  );

  // A finger moves more often than the screen draws, so each frame goes to where it is by then.
  const wanted = useRef<number | null>(null);
  const frame = useRef(0);

  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  const goAlong = (at: number): void => {
    const isDue = wanted.current !== null;

    wanted.current = at;

    if (isDue) return;

    frame.current = requestAnimationFrame(() => {
      const place = placeAlong(track, wanted.current ?? 0);

      wanted.current = null;

      if (place !== null) onJump(place);
    });
  };

  const drag = (on: boolean): void => {
    setIsDragging(on);
    onDrag(on);

    if (on) void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  };

  // The photos can become so few during a drag that there is nothing to scrub.
  const endDrag = useEffectEvent(() => {
    if (isDragging) onDrag(false);
  });

  useEffect(() => () => endDrag(), []);

  const pan = usePanGesture({
    minDistance: 0,
    shouldCancelWhenOutside: false,
    onActivate: () => {
      "worklet";
      grabbedAt.set(along.get());
      finger.set(along.get());
      dragging.set(true);
      seen.set(1);
      scheduleOnRN(drag, true);
    },
    onUpdate: (event) => {
      "worklet";
      finger.set(clamp(grabbedAt.get() + event.translationY / room));
      scheduleOnRN(goAlong, finger.get());
    },
    onFinalize: () => {
      "worklet";

      if (!dragging.get()) return;
      dragging.set(false);
      seen.set(goLater());
      scheduleOnRN(drag, false);
    },
  });

  // Out of the way of the photos while it can't be seen.
  const thumb = useAnimatedStyle(() => ({
    opacity: seen.get(),
    transform: [
      { translateY: along.get() * room },
      { translateX: seen.get() === 0 ? 2 * THUMB : 0 },
    ],
  }));

  const { blocks } = grid;

  const aimed =
    !isDragging && view.aim !== null ? blocks[monthAt(view, view.top)]?.month : undefined;

  const shown = aimed ?? month;

  const step = ({ nativeEvent }: AccessibilityActionEvent): void => {
    const by = nativeEvent.actionName === "increment" ? -1 : 1;
    const at = blocks.findIndex((block) => block.month <= shown);
    const next = blocks[Math.max(0, at + by)];

    onJump(next === undefined ? endOf(grid.order) : { month: next.month, share: 0 });
  };

  return (
    <View
      pointerEvents="box-none"
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel="Date"
      accessibilityValue={{ text: monthTitle(shown) }}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={step}
      className="absolute right-0 w-11"
      style={{ top: bar + MARGIN, height }}
    >
      {isDragging ? (
        <View
          pointerEvents="none"
          className="absolute -top-2 right-0 -bottom-2 w-24 bg-bg/85"
          style={{ height: height + 2 * MARGIN }}
        >
          {years.map((mark) => (
            <View
              key={mark.year}
              className="absolute right-12"
              style={{ top: MARGIN + mark.along * room + THUMB / 2 - 10 }}
            >
              <Text variant="label" tone="muted" maxFontSizeMultiplier={1.3}>
                {mark.year}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
      <GestureDetector gesture={pan}>
        <Animated.View
          className="absolute top-0 right-0 w-11 flex-row items-center justify-end"
          style={[{ height: THUMB }, thumb]}
        >
          <View
            pointerEvents="none"
            className={`absolute w-56 items-end ${isDragging ? "right-28" : "right-12"}`}
          >
            <View className="rounded-pill bg-text px-3 py-1.5">
              <Text variant="label" tone="onText" maxFontSizeMultiplier={2} numberOfLines={1}>
                {shortMonth(shown)}
              </Text>
            </View>
          </View>
          <View
            className={`h-12 w-9 items-center justify-center rounded-l-pill ${isDragging ? "bg-accent" : "bg-text"}`}
          >
            <ChevronsUpDown size={20} strokeWidth={1.75} color={isDragging ? "#ffffff" : letters} />
          </View>
        </Animated.View>
      </GestureDetector>
    </View>
  );
}
