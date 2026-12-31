/**
 * What two fingers on the timeline do: whether they pinch it, or one scrolls while the other lies on
 * the glass, as a thumb does that holds an iPad. It runs on the UI thread, with each touch.
 */

/** A point on the glass, in points. */
export interface Point {
  readonly x: number;
  readonly y: number;
}

/** A finger on the glass. */
export interface Finger extends Point {
  /** The same for as long as the finger stays down. */
  readonly id: number;
}

/** A finger where and when it came down, in milliseconds. */
interface Landed extends Finger {
  readonly when: number;
}

type Two = readonly [Finger, Finger];

/** The two fingers followed. */
export interface Pair {
  readonly now: Two;
  /** Where they were when they were last seen to do anything but pinch: they are judged from there. */
  readonly from: Two;
  /** Whether they came down together and went nowhere since, so nothing else was meant by either. */
  readonly isTogether: boolean;
  /** How far apart they were as their pinch began; null while it is none. */
  readonly apart: number | null;
}

/** All fingers on the glass. */
export interface Hand {
  readonly landed: ReadonlyArray<Landed>;
  /** The two of them that are followed, if there are two. */
  readonly pair: Pair | null;
}

/**
 * Two fingers came down together when the second one came at most this long after the first, in
 * milliseconds, and the first had not begun to scroll. A hand brings both down in one movement, a few
 * touches apart. A second movement after the first takes a person longer, about 200 ms: a thumb that
 * came down to hold the device has rested for that long before a finger scrolls.
 */
const TOGETHER_MS = 100;

/** How far a finger goes before it means to go anywhere, in points, as iOS's own scroll view has it. */
const MEANT = 10;

/** The least that each finger does of a pinch of two that came down together, in points. */
const STIRS = 3;

/**
 * The same when they did not. A thumb that rests is never quite still, and slips now and then, but by
 * less.
 */
const MOVES = 9;

/**
 * How much nearer or further apart two that came down together are in a pinch to which one of them
 * does nothing, in points. As two scroll together, one may start a touch later, and is that far
 * behind: 17 ms of a fast flick are some 30 points.
 */
const NEARER = 30;

/**
 * How far a finger goes without a pinch before both are judged by what they do from there on, in
 * points. So a pinch can begin at any time of a scroll, and a thumb that gives way little by little
 * in a long one is none.
 */
const ANEW = 60;

const apartOf = ([one, other]: readonly [Point, Point]): number => {
  "worklet";

  return Math.hypot(other.x - one.x, other.y - one.y);
};

/** The point between two fingers. */
const between = ([one, other]: readonly [Point, Point]): Point => {
  "worklet";

  return { x: (one.x + other.x) / 2, y: (one.y + other.y) / 2 };
};

/**
 * Whether fingers pinch by how much nearer they came or further apart they went: by half of what the
 * hand went, or more. So one may stay while the other comes to it, as Apple's Photos has it too, and
 * the hand may go along. Fingers that scroll together go far, and stay about as far apart.
 */
const isNearerOrFurther = (from: Two, now: Two): boolean => {
  "worklet";

  const change = Math.abs(apartOf(now) - apartOf(from));

  return change >= NEARER && change >= apartOf([between(from), between(now)]) / 2;
};

/**
 * Whether fingers pinch by what each of them does: both went `least` or more along the line between
 * them, one against the other, and by more in all than the hand went. A finger that scrolls past a
 * resting one comes nearer to it or goes away from it as well.
 */
const isAgainst = (from: Two, now: Two, least: number): boolean => {
  "worklet";

  const apart = apartOf(from);
  const x = (from[1].x - from[0].x) / apart;
  const y = (from[1].y - from[0].y) / apart;
  const one = (from[0].x - now[0].x) * x + (from[0].y - now[0].y) * y;
  const other = (now[1].x - from[1].x) * x + (now[1].y - from[1].y) * y;
  const went = apartOf([between(from), between(now)]);

  return (
    one * other > 0 &&
    Math.min(Math.abs(one), Math.abs(other)) >= least &&
    Math.abs(one + other) >= went
  );
};

/** Two fingers that are followed from now on. */
const pairOf = (now: Two, landed: ReadonlyArray<Landed>): Pair => {
  "worklet";

  const [one, other] = now.map(({ id }) => landed.find((each) => each.id === id));

  const isTogether =
    one !== undefined &&
    other !== undefined &&
    Math.abs(one.when - other.when) <= TOGETHER_MS &&
    Math.max(apartOf([one, now[0]]), apartOf([other, now[1]])) < MEANT;

  return { now, from: now, isTogether, apart: null };
};

/**
 * The two followed once they are where `now` has them. Of two that came down together one may do all
 * of a pinch. Otherwise the one that stays may be a thumb at rest, so it takes both.
 */
const pairAfter = (pair: Pair, now: Two): Pair => {
  "worklet";

  const { from, isTogether, apart } = pair;

  if (apart !== null) return { ...pair, now };

  const isPinch = isTogether
    ? isAgainst(from, now, STIRS) || isNearerOrFurther(from, now)
    : isAgainst(from, now, MOVES);

  if (isPinch) {
    return { ...pair, now, apart: Math.max(1, apartOf(now)) };
  }

  return Math.max(apartOf([from[0], now[0]]), apartOf([from[1], now[1]])) >= ANEW
    ? { now, from: now, isTogether: false, apart }
    : { ...pair, now };
};

/**
 * The hand after the fingers on the glass moved, came, or left; null once there is none. A third
 * finger changes nothing for the two that are followed, and a pinch lasts until one of its own leaves.
 *
 * @param fingers - Every finger on the glass.
 * @param when - The time, in milliseconds.
 */
export const handAfter = (
  hand: Hand | null,
  fingers: ReadonlyArray<Finger>,
  when: number,
): Hand | null => {
  "worklet";

  if (fingers.length === 0) return null;

  const landed = fingers.map(
    (finger) => hand?.landed.find(({ id }) => id === finger.id) ?? { ...finger, when },
  );

  const pair = hand?.pair ?? null;
  const [one, other] = (pair?.now ?? []).map(({ id }) => fingers.find((each) => each.id === id));

  if (pair !== null && one !== undefined && other !== undefined) {
    return { landed, pair: pairAfter(pair, [one, other]) };
  }

  const [first, second] = fingers;

  return {
    landed,
    pair: first === undefined || second === undefined ? null : pairOf([first, second], landed),
  };
};

/** How many times as far apart as at its start the fingers of a pinch are. */
export const scaleOf = ({ now, apart }: Pair): number => {
  "worklet";

  return apart === null ? 1 : Math.max(1, apartOf(now)) / apart;
};

/** The point between the two fingers. */
export const middleOf = ({ now }: Pair): Point => {
  "worklet";

  return between(now);
};
