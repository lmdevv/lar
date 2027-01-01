/**
 * Compares the lyrics LRCLIB found with the song they were found for. LRCLIB matches by tags and
 * length, so it may hold the lines of another release, whose first line comes sooner or later.
 */
import type { LrclibLyricSet } from "@lar-media/contracts/models/music";
import { Effect, Option, Predicate } from "effect";

import { spokenUntil } from "../../sync/subtitle-text.ts";
import { Fit, fitLyrics } from "../../sync/timing-fit.ts";
import type { Line } from "../../sync/timing-fit.ts";
import { readActivity } from "../../sync/vocal-activity.ts";
import * as TrackSources from "../track-sources.ts";

/** Listeners do not notice less, and a line's start is not known more closely than about this. */
const UNHEARD_MS = 400;

/** The sung lines of the lyrics a song shows first, or none when they are not timed. */
const linesOf = (sets: ReadonlyArray<LrclibLyricSet>): ReadonlyArray<Line> => {
  const [timed] = sets.flatMap(({ kind, body }) =>
    kind === "main" && Predicate.isTagged(body, "Synced") ? [body.lines] : [],
  );

  return (timed ?? []).flatMap(({ text, startMs, endMs }, index) => {
    const end = endMs ?? timed?.[index + 1]?.startMs ?? Infinity;
    const words = text.trim();

    return words === "" ? [] : [{ startMs, endMs: spokenUntil(startMs, end, words) }];
  });
};

/**
 * How far the audio of `trackId` puts timed lyrics from where they are, in milliseconds: 0 when
 * they fit or no other place could be proven. None when they are not timed or the song could not
 * be read.
 */
export const heardShift = Effect.fn("Lyrics.heardShift")(function* (
  trackId: string,
  sets: ReadonlyArray<LrclibLyricSet>,
) {
  const lines = linesOf(sets);

  if (lines.length === 0) return Option.none<number>();

  return yield* Effect.gen(function* () {
    const sources = yield* TrackSources.Service;
    const track = yield* sources.resolve(trackId);

    if (Option.isNone(track)) return Option.none<number>();

    const path = yield* TrackSources.realFileOf(track.value.path, track.value.roots);

    if (Option.isNone(path)) return Option.none<number>();

    const fit = fitLyrics(yield* readActivity(path.value), lines);
    const shift = Fit.$is("Fitted")(fit) ? (fit.map[0]?.offsetMs ?? 0) : 0;

    return Option.some(Math.abs(shift) < UNHEARD_MS ? 0 : shift);
  }).pipe(
    Effect.timeout("5 minutes"),
    Effect.catch((error) =>
      Effect.logWarning("Lyrics.song_unread", error).pipe(Effect.as(Option.none<number>())),
    ),
  );
});
