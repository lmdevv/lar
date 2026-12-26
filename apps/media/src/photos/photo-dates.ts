/**
 * When a photo was taken: the wall-clock time where it was taken, stored as if that clock were UTC,
 * so a holiday photo sorts under the day the person lived. Pure: dates come in as the text a tag or
 * a file name holds.
 */
import { Schema } from "effect";

/** A wall-clock time as the milliseconds since 1970 it would be if that clock showed UTC. */
export const WallClockMillis = Schema.Int.pipe(Schema.brand("WallClockMillis"));

/** A wall-clock time as the milliseconds since 1970 it would be if that clock showed UTC. */
export type WallClockMillis = typeof WallClockMillis.Type;

/** A date a tag holds. */
export interface TaggedDate {
  readonly at: WallClockMillis;
  /** Minutes the clock was ahead of UTC, or null when the tag does not say. */
  readonly offset: number | null;
  /** The tag says its clock is UTC (`Z`), not the clock where the photo was taken. */
  readonly utc: boolean;
}

/** The first year a date may be in. One before it is a clock nobody set, or no date. */
const EARLIEST_YEAR = 1900;

/** The furthest a place's clock is from UTC, in minutes: +14:00, on Kiribati's Line Islands. */
export const MAX_OFFSET_MINUTES = 14 * 60;

/** The wall clock showing these parts; undefined when none does, or only one after `latest`. */
const wallClock = (
  latest: number,
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
  millisecond = 0,
): WallClockMillis | undefined => {
  const at = Date.UTC(year, month - 1, day, hour, minute, second, millisecond);
  const date = new Date(at);

  // `Date.UTC` rolls a 31st of June over into July, which these comparisons catch. A cleared clock
  // reads the start of 1970.
  const real =
    year >= EARLIEST_YEAR &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    hour < 24 &&
    minute < 60 &&
    second < 60 &&
    at !== 0 &&
    at <= latest;

  return real ? WallClockMillis.make(at) : undefined;
};

/** Some programs part a date's numbers with `-` or `/`, and XMP may leave out the seconds. */
const TAG_DATE =
  /^(\d{4})([:/-])(\d\d)\2(\d\d) (\d\d):(\d\d)(?::(\d\d)(?:\.(\d+))?)?(?:(Z)|([+-])(\d\d):?(\d\d))?$/u;

/**
 * The date in an exiftool date tag, such as `2024:07:14 18:30:00.25+09:00`, if it holds a real one
 * no later than `latest`.
 */
export const parseTagDate = (text: string, latest: number): TaggedDate | undefined => {
  const match = TAG_DATE.exec(text);

  if (match === null) return undefined;
  const [, year, , month, day, hour, minute, second = 0, fraction = "", ...zone] = match;
  const [zulu, sign, ahead, past] = zone;

  const at = wallClock(
    latest,
    Number(year),
    Number(month),
    Number(day),
    // Android's hours that count from 1 to 24 make 00:10 the 24:10 of the same day.
    hour === "24" ? 0 : Number(hour),
    Number(minute),
    Number(second),
    Number(fraction.slice(0, 3).padEnd(3, "0")),
  );

  if (at === undefined) return undefined;

  if (zulu !== undefined) return { at, offset: 0, utc: true };

  if (sign === undefined) return { at, offset: null, utc: false };
  const minutes = Number(ahead) * 60 + Number(past);
  const real = minutes <= MAX_OFFSET_MINUTES && Number(past) < 60;

  // The clock still says when, whatever a nonsensical offset says.
  return { at, offset: real ? (sign === "-" ? 0 - minutes : minutes) : null, utc: false };
};

/** A date in a file's name. */
interface NamedDate {
  readonly at: WallClockMillis;
  /** Whether the name holds a time too; without one, `at` is that day's midnight. */
  readonly timed: boolean;
}

/**
 * A date, then perhaps a time, as phones, cameras, and screenshots name files: `IMG_20240714_183000`,
 * `PXL_20240714_183000123`, `2024-07-14 18.30.00`, `Screenshot 2024-07-14 at 18.30.00`,
 * `IMG-20240714-WA0003`. Digits right before or after it make it part of some other number.
 */
const NAMED_DATE =
  /(?<!\d)((?:19|20)\d\d)([-_.]?)(\d\d)\2(\d\d)(?:(?:[-_. T]| at )?(\d\d)([-_.:]?)(\d\d)\6(\d\d)(\d{3})?)?(?!\d)/gu;

/** The first real date no later than `latest` in a file's name, if it holds one. */
export const parseNameDate = (name: string, latest: number): NamedDate | undefined => {
  for (const match of name.matchAll(NAMED_DATE)) {
    const [, year, , month, day, hour, , minute, second, millisecond] = match;
    const date = [latest, Number(year), Number(month), Number(day)] as const;

    if (hour !== undefined) {
      const at = wallClock(
        ...date,
        Number(hour),
        Number(minute),
        Number(second),
        Number(millisecond ?? 0),
      );

      if (at !== undefined) return { at, timed: true };
    }

    const midnight = wallClock(...date);

    if (midnight !== undefined) return { at: midnight, timed: false };
  }

  return undefined;
};
