import type { MediaSegment } from "@lar-media/contracts/segments";
import { Effect, Schema, Stream, type Scope } from "effect";

import * as MediaTools from "../media/media-tools.ts";

// Chromaprint algorithm 1 advances 1,365 samples per word, with about 2.6 s of context.
const SAMPLE_RATE = 11_025;

const STEP_MS = (1365 * 1000) / SAMPLE_RATE;

const CENTER_MS = 1300;

const BLOCK = 8;

const MAX_BUCKET = 8;

const HEAD_MS = 600_000;

const TAIL_MS = 300_000;

/** Maximum Chromaprint words in one bounded window. */
export const MAX_WORDS = Math.ceil(HEAD_MS / STEP_MS);

const MAX_SILENCES = Math.ceil(HEAD_MS / 350);

const Interval = Schema.Struct({ startMs: Schema.Natural, endMs: Schema.Natural });

type Interval = typeof Interval.Type;

/** One bounded Chromaprint window. All times are absolute in the episode. */
export const Fingerprint = Schema.Struct({
  startMs: Schema.Natural,
  values: Schema.Array(Schema.Finite.check(Schema.isUint32())).check(Schema.isMaxLength(MAX_WORDS)),
  silence: Schema.Array(Interval).check(Schema.isMaxLength(MAX_SILENCES)),
});

/** The cache representation includes silence so edits never require a second decode. */
export type Fingerprint = typeof Fingerprint.Type;

type Kind = "intro" | "credits";

const parseSilence = (metadata: string, offset: number, limit: number) => {
  const silence: Interval[] = [];
  let startMs: number | undefined;

  for (const [, event, seconds] of metadata.matchAll(/^lavfi\.silence_(start|end)=(\S+)$/gm)) {
    const time = offset + Math.round(Number(seconds) * 1000);

    if (!Number.isSafeInteger(time) || time < offset || time > limit) continue;

    if (event === "start") startMs = time;
    else if (startMs !== undefined && time > startMs) {
      silence.push({ startMs, endMs: time });
      startMs = undefined;
    }
  }

  // A trailing silence has no subsequent audio frame on which to report its end.
  if (startMs !== undefined && startMs < limit) silence.push({ startMs, endMs: limit });

  return silence;
};

const failed = (stderr: string, cause: unknown = null) =>
  new MediaTools.MediaToolFailed({
    tool: "ffmpeg",
    exitCode: null,
    signal: null,
    stderr,
    stderrHead: "",
    cause,
  });

/** Decode one end of a checked file once. The raw words and silence metadata use separate pipes. */
export const fingerprint = Effect.fn("Segments.fingerprint")(
  function* (
    path: string,
    durationMs: number,
    kind: Kind,
  ): Effect.fn.Return<Fingerprint, MediaTools.MediaToolFailed, MediaTools.Service | Scope.Scope> {
    const tools = yield* MediaTools.Service;

    const lengthMs = Math.floor(
      kind === "intro" ? Math.min(durationMs / 4, HEAD_MS) : Math.min(durationMs * 0.15, TAIL_MS),
    );

    const startMs = kind === "intro" ? 0 : Math.round(durationMs) - lengthMs;

    if (lengthMs < 8000) return { startMs, values: [], silence: [] };

    const args = [
      "-nostdin",
      "-v",
      "error",
      "-threads",
      "1",
      "-filter_threads",
      "1",
      "-ss",
      String(startMs / 1000),
      "-t",
      String(lengthMs / 1000),
      "-protocol_whitelist",
      "file",
      "-i",
      path,
      "-map",
      "0:a:0",
      "-af",
      `aresample=${String(SAMPLE_RATE)}:ochl=mono:osf=s16:first_pts=0,silencedetect=n=-35dB:d=0.35,ametadata=mode=print:file=-`,
      "-f",
      "chromaprint",
      "-fp_format",
      "raw",
      "pipe:3",
    ];

    let metadata = "";

    const tool = yield* tools.startFfmpegPiped(
      args,
      (text) => {
        metadata += text;
      },
      { background: true },
    );

    const chunks = yield* Stream.runCollect(
      Stream.fromAsyncIterable(tool.output, (cause) => failed("Could not read Chromaprint", cause)),
    );

    yield* tool.exit;

    const raw = Buffer.concat(chunks);

    if (raw.length % 4 !== 0 || raw.length > MAX_WORDS * 4)
      return yield* failed("Invalid Chromaprint length");

    const values = Array.from({ length: raw.length / 4 }, (_, index) =>
      raw.readUInt32LE(index * 4),
    );

    return { startMs, values, silence: parseSilence(metadata, startMs, startMs + lengthMs) };
  },
  Effect.scoped,
  Effect.timeoutOrElse({
    duration: "90 seconds",
    orElse: () => Effect.fail(failed("Chromaprint timed out")),
  }),
);

interface Episode {
  readonly durationMs: number;
  readonly fileId: string;
  readonly intro?: Fingerprint;
  readonly credits?: Fingerprint;
  readonly manual?: readonly MediaSegment[];
}

interface Candidate extends Interval {
  readonly seeded: boolean;
  readonly peer: string;
}

// Each 16-bit half votes independently so codec differences can change bits without
// losing the alignment. Ignore common buckets (silence, drones) before counting offsets.
const keys = (word: number) => [word & 0xffff, 0x10000 + (word >>> 16)];

const indexWords = (values: readonly number[]) => {
  const index = new Map<number, number[]>();

  for (const [i, word] of values.entries()) {
    for (const key of keys(word)) {
      const bucket = index.get(key);

      if (bucket === undefined) index.set(key, [i]);
      else if (bucket.length <= MAX_BUCKET) bucket.push(i);
    }
  }

  return index;
};

const offsets = (index: Map<number, number[]>, values: readonly number[]) => {
  const votes = new Map<number, number>();

  for (const [j, word] of values.entries()) {
    for (const key of keys(word)) {
      const bucket = index.get(key);

      if (bucket === undefined || bucket.length > MAX_BUCKET) continue;

      for (const i of bucket) {
        const delta = i - j;

        votes.set(delta, (votes.get(delta) ?? 0) + 1);
      }
    }
  }

  return [...votes]
    .filter(([, count]) => count >= 8)
    .toSorted((a, b) => b[1] - a[1])
    .slice(0, 4);
};

const distance = (left: number, right: number) => {
  let bits = left ^ right;
  let count = 0;

  while (bits !== 0) {
    bits &= bits - 1;
    count++;
  }

  return count;
};

// Check the full words in one-second blocks. A block of near-constant words cannot
// extend a logo through silence. Allow a single damaged block inside a theme.
function* agreements(a: readonly number[], b: readonly number[], delta: number) {
  const limit = Math.min(a.length, b.length + delta);
  let first = 0;
  let end = 0;
  let lastAgreement = 0;

  for (let i = Math.max(0, delta); i + BLOCK <= limit; i += BLOCK) {
    let errors = 0;
    const leftWords = new Set<number>();
    const rightWords = new Set<number>();

    for (let j = i; j < i + BLOCK; j++) {
      const left = a[j];
      const right = b[j - delta];

      if (left === undefined || right === undefined) return;

      leftWords.add(left);
      rightWords.add(right);
      errors += distance(left, right);
    }

    if (errors <= BLOCK * 5 && leftWords.size >= 4 && rightWords.size >= 4) {
      // A noisier mix can bridge two clean sections of the song. It cannot
      // establish either boundary, where a scene can play over the music.
      lastAgreement = i + BLOCK;

      if (errors > BLOCK * 4) continue;

      if (end === 0) first = i;
      end = i + BLOCK;
    } else if (end > 0 && i > lastAgreement) {
      yield { first, end };
      end = 0;
    }
  }

  if (end > 0) yield { first, end };
}

// At a short pause the context can span both cuts. Allow one extra half-window
// toward the theme so the skip lands before the next scene starts.
const nearest = (time: number, edges: readonly number[], side: "start" | "end") => {
  let best = time;
  let distanceMs = Infinity;

  for (const edge of edges) {
    const difference = Math.abs(edge - time);

    const inward = side === "end" ? edge < time : edge > time;
    const limit = BLOCK * STEP_MS + (inward ? 2 : 1) * CENTER_MS;

    if (difference < limit && difference < distanceMs) {
      best = edge;
      distanceMs = difference;
    }
  }

  return best;
};

const candidate = (
  target: Fingerprint,
  first: number,
  end: number,
  peer: Episode,
  kind: Kind,
  offsetMs: number,
): Candidate | undefined => {
  const start = target.startMs + Math.round(first * STEP_MS + CENTER_MS);
  const stop = target.startMs + Math.round(end * STEP_MS + CENTER_MS);
  const seed = peer.manual?.find((s) => s.kind === "intro" && s.source === "manual");

  if (kind === "intro" && seed !== undefined) {
    const startMs = seed.startMs + offsetMs;
    const endMs = seed.endMs + offsetMs;
    const overlap = Math.min(endMs, stop) - Math.max(start, startMs);

    // Eight seconds of audio leave five full blocks after Chromaprint consumes its context.
    if (
      startMs < -STEP_MS ||
      overlap < Math.floor(5 * BLOCK * STEP_MS) ||
      overlap < (endMs - startMs) * 0.6 ||
      start > startMs + 2600 ||
      stop < endMs - 2600
    )
      return undefined;

    return { startMs: Math.max(0, startMs), endMs, peer: peer.fileId, seeded: true };
  }

  if (stop - start < 16_000 || stop - start > 180_000) return undefined;

  // After a cold open, a pause can come just before the last spoken line.
  // Only leading silence can justify moving the intro earlier than the match.
  const starts = target.silence
    .filter((s) => kind === "credits" || s.startMs === 0 || s.endMs >= start)
    .map((s) => s.endMs);

  const startMs = nearest(start, [target.startMs, ...starts], "start");

  const endMs = nearest(
    stop,
    target.silence.map((s) => s.startMs),
    "end",
  );

  return { startMs, endMs: Math.min(endMs, stop), seeded: false, peer: peer.fileId };
};

// Count independent episodes, even if several offsets of the same chorus matched.
// Among equally corroborated candidates prefer the longer theme. A short studio ident
// can recur in every episode, including episodes with a different title sequence.
const choose = (
  matches: readonly Candidate[],
  kind: Kind,
  durationMs: number,
): MediaSegment | undefined => {
  const ranked = matches.map((match) => {
    const peers = new Set<string>();

    for (const other of matches) {
      if (
        Math.abs(other.startMs - match.startMs) < 3000 &&
        Math.abs(other.endMs - match.endMs) < 3000
      )
        peers.add(other.peer);
    }

    const length = match.endMs - match.startMs;

    return { ...match, length, corroborated: peers.size >= 2 && length >= 25_000 };
  });

  const [best] = ranked.toSorted(
    (a, b) =>
      Number(b.seeded) - Number(a.seeded) ||
      Number(b.corroborated) - Number(a.corroborated) ||
      b.length - a.length ||
      a.startMs - b.startMs,
  );

  if (best === undefined) return undefined;

  const { startMs, endMs } = best;

  // Allow a short production logo after the song. Earlier matches may be score
  // over a closing scene. Neither establishes that the credits are final.
  if (kind === "credits") {
    const confidence = durationMs - endMs <= 15_000 ? 0.7 : 0.5;

    return { kind, startMs, endMs, source: "audio", final: false, confidence };
  }

  const confidence = best.seeded || best.corroborated ? 0.9 : 0.7;

  return { kind, startMs, endMs, source: "audio", confidence };
};

/** Match episodes independently within a season, so multiple themes can coexist. */
export const matchSeason = Effect.fn("Segments.matchSeason")(function* (
  episodes: readonly Episode[],
): Effect.fn.Return<Map<string, MediaSegment[]>> {
  const result = new Map<string, MediaSegment[]>();

  // The same pair always uses the same index, whichever episode queued the job.
  const ordered = episodes.toSorted((a, b) => a.fileId.localeCompare(b.fileId));

  for (const kind of ["intro", "credits"] as const) {
    const candidates = new Map<string, Candidate[]>();

    for (const episode of episodes) candidates.set(episode.fileId, []);

    for (const [i, left] of ordered.entries()) {
      const a = left[kind];

      if (a === undefined) continue;

      const index = indexWords(a.values);

      for (const right of ordered.slice(i + 1)) {
        const b = right[kind];

        if (b === undefined || left.fileId === right.fileId) continue;

        yield* Effect.yieldNow;

        for (const [delta] of offsets(index, b.values)) {
          const shift = a.startMs - b.startMs + Math.round(delta * STEP_MS);

          for (const { first, end } of agreements(a.values, b.values, delta)) {
            const leftMatch = candidate(a, first, end, right, kind, shift);
            const rightMatch = candidate(b, first - delta, end - delta, left, kind, -shift);

            if (leftMatch !== undefined) candidates.get(left.fileId)?.push(leftMatch);

            if (rightMatch !== undefined) candidates.get(right.fileId)?.push(rightMatch);
          }
        }
      }
    }

    for (const { fileId, durationMs } of ordered) {
      const segment = choose(candidates.get(fileId) ?? [], kind, durationMs);

      if (segment !== undefined) {
        const segments = result.get(fileId) ?? [];

        segments.push(segment);
        result.set(fileId, segments);
      }
    }
  }

  return result;
});
