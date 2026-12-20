import type { MediaSegment } from "@lar-media/contracts/segments";
import { Duration, Effect, FileSystem, Option } from "effect";

import * as MediaConfig from "../media-config.ts";
import * as MediaTools from "../media/media-tools.ts";
import type { CheckedMediaFile, CheckedSidecar } from "../playback/file-resolver.ts";
import { burnableText, readWithin, textStyle } from "../subtitles/burned-text.ts";
import { type Cue, parseAss, subtitleCandidates } from "./subtitles-cues.ts";

// Keep at most two sidecars and one embedded stream. Bounded head and tail reads avoid scanning
// the middle of multi-gigabyte containers where no segment rule inspects cues.
const MAX_BYTES = 4 * 1024 * 1024;

const PROTECT_MARGIN_MS = 90_000;

const MIN_SKIP_FRACTION = 0.15;

const INPUT_OPTIONS = [
  "-v",
  "error",
  "-max_alloc",
  String(MAX_BYTES * 8),
  "-protocol_whitelist",
  "file",
];

const CONTAINERS = ["-format_whitelist", "matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,avi,mpegts,mpeg"];

/** Earliest tail position where `protectScenes` can inspect cues. */
const protectTailStartMs = (durationMs: number): number =>
  Math.max(0, Math.max(Math.floor(durationMs * 0.8), durationMs - 600_000) - PROTECT_MARGIN_MS);

/**
 * Head and tail bounds for embedded text subtitles. Episodes inspect opening recaps and themes at
 * the head plus endings, previews, and returning dialogue at the tail. Movies inspect only the
 * tail for returning dialogue during credits.
 */
const embeddedTextRanges = (
  durationMs: number,
  episode: boolean,
): ReadonlyArray<{ readonly startMs: number; readonly endMs?: number }> => {
  const protectStart = protectTailStartMs(durationMs);

  if (!episode) {
    return protectStart >= durationMs * MIN_SKIP_FRACTION
      ? [{ startMs: protectStart }]
      : [{ startMs: 0 }];
  }

  const headEndMs = Math.min(durationMs, Math.min(360_000, Math.ceil(durationMs * 0.25)) + 185_000);
  const endingStartMs = Math.max(Math.floor(durationMs * 0.7), durationMs - 485_000);
  const tailStartMs = Math.max(0, Math.min(endingStartMs, protectStart));

  if (tailStartMs - headEndMs < durationMs * MIN_SKIP_FRACTION) {
    return [{ startMs: 0 }];
  }

  return [{ startMs: 0, endMs: headEndMs }, { startMs: tailStartMs }];
};

const mergeCues = (groups: ReadonlyArray<ReadonlyArray<Cue>>): ReadonlyArray<Cue> => {
  const seen = new Set<string>();
  const merged: Array<Cue> = [];

  for (const group of groups) {
    for (const cue of group) {
      const key = `${String(cue.startMs)}:${String(cue.endMs)}:${cue.role}`;

      if (seen.has(key)) continue;

      seen.add(key);
      merged.push(cue);
    }
  }

  return merged.toSorted((a, b) => a.startMs - b.startMs);
};

const readText = Effect.fnUntraced(function* (
  input: ReadonlyArray<string>,
  stream: string,
  codec: string,
  durationMs: number,
  outputArgs: ReadonlyArray<string> = [],
) {
  const tools = yield* MediaTools.Service;

  const running = yield* tools.startFfmpegPiped(
    [
      "-nostdin",
      ...INPUT_OPTIONS,
      ...input,
      ...outputArgs,
      "-map",
      stream,
      "-c:s",
      textStyle(codec) === "styled" ? "copy" : "ass",
      "-f",
      "ass",
      "pipe:3",
    ],
    undefined,
    { background: true },
  );

  const script = yield* Effect.tryPromise({
    try: () => readWithin(running.output, MAX_BYTES),
    catch: (cause) =>
      new MediaTools.MediaToolFailed({
        tool: "ffmpeg",
        exitCode: null,
        signal: null,
        stderr: "Unreadable subtitle pipe",
        stderrHead: "",
        cause,
      }),
  });

  if (script === undefined) return [];

  yield* running.exit;

  return parseAss(script, durationMs);
}, Effect.scoped);

const readEmbeddedText = Effect.fnUntraced(function* (
  file: CheckedMediaFile,
  index: number,
  codec: string,
  durationMs: number,
  episode: boolean,
) {
  const ranges = embeddedTextRanges(durationMs, episode);
  const stream = `0:${String(index)}`;

  const parts = yield* Effect.forEach(
    ranges,
    ({ startMs, endMs }) => {
      const bounded = startMs > 0 || endMs !== undefined;

      const seek = [
        ...(startMs > 0 ? ["-ss", String(file.probe.startSeconds + startMs / 1000)] : []),
        ...(bounded ? ["-copyts"] : []),
      ];

      const limit =
        endMs !== undefined ? ["-to", String(file.probe.startSeconds + endMs / 1000)] : [];

      return readText([...seek, ...CONTAINERS, "-i", file.path], stream, codec, durationMs, limit);
    },
    { concurrency: 1 },
  );

  const offsetMs = Math.round(file.probe.startSeconds * 1000);

  const adjusted =
    offsetMs === 0
      ? parts
      : parts.map((cues) =>
          cues.flatMap((cue) => {
            const startMs = cue.startMs - offsetMs;
            const endMs = cue.endMs - offsetMs;

            return endMs > startMs && startMs >= 0 ? [{ ...cue, startMs, endMs }] : [];
          }),
        );

  return adjusted.length === 1 ? (adjusted[0] ?? []) : mergeCues(adjusted);
});

const readSidecar = Effect.fnUntraced(function* (track: CheckedSidecar, durationMs: number) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.stat(track.readPath);

  if (info.type !== "File" || Number(info.size) > MAX_BYTES) return [];

  // Force the demuxer so a mislabeled playlist cannot select its own input.
  const format = { vtt: "webvtt", srt: "srt", ass: "ass", ssa: "ass" }[track.format];

  return yield* readText(["-f", format, "-i", track.readPath], "0:s:0", track.format, durationMs);
});

const readPackets = Effect.fnUntraced(function* (
  file: CheckedMediaFile,
  index: number,
  durationMs: number,
) {
  const tools = yield* MediaTools.Service;
  const tailStartMs = protectTailStartMs(durationMs);
  const bounded = tailStartMs >= durationMs * MIN_SKIP_FRACTION;
  const startSec = file.probe.startSeconds + tailStartMs / 1000;
  const endSec = file.probe.startSeconds + durationMs / 1000 + 60;

  const probe = (intervalArgs: ReadonlyArray<string>) =>
    tools.ffprobeUntil(
      [
        ...INPUT_OPTIONS,
        ...CONTAINERS,
        ...intervalArgs,
        "-select_streams",
        String(index),
        "-show_entries",
        "packet=pts_time",
        "-of",
        "csv=p=0",
        file.path,
      ],
      (text) => text.length >= MAX_BYTES,
    );

  const listing = bounded
    ? yield* probe(["-read_intervals", `${String(startSec)}%${String(endSec)}`]).pipe(
        Effect.catchTag("MediaToolFailed", () => probe([])),
      )
    : yield* probe([]);

  if (listing.length >= MAX_BYTES) return [];

  // Bitmap display and clear packets both count as activity. A gap only
  // starts once the display has cleared. There is no text to classify.
  const lines = listing.split("\n", 25_001);

  if (lines.length > 25_000) return [];

  return lines.flatMap((line): ReadonlyArray<Cue> => {
    if (!/^\d+\.\d+$/u.test(line)) return [];

    const startMs = Math.round((Number(line) - file.probe.startSeconds) * 1000);

    return startMs >= 0 && startMs < durationMs
      ? [{ startMs, endMs: startMs, role: "dialogue" }]
      : [];
  });
});

interface Track {
  readonly language?: string | undefined;
  readonly default: boolean;
  readonly hearingImpaired: boolean;
}

const preference = (track: Track) =>
  Number(track.language === "eng" || track.language === "en") * 4 +
  Number(track.hearingImpaired) * 2 +
  Number(track.default);

/**
 * Read bounded subtitle tracks for `file` without depending on cross-episode audio matches.
 * Only paths checked by the resolver are opened. Unreadable tracks supply no cues.
 */
export const readSubtitleTracks = Effect.fn("Segments.readSubtitleTracks")(function* (
  file: CheckedMediaFile,
  durationMs: number,
  episode: boolean,
): Effect.fn.Return<
  ReadonlyArray<ReadonlyArray<Cue>>,
  never,
  MediaTools.Service | FileSystem.FileSystem | MediaConfig.Service
> {
  const config = yield* MediaConfig.Service;
  const timeout = Duration.min(config.fileScanTimeout, Duration.seconds(45));

  const sidecars = file.subtitles
    .filter((track) => !track.forced)
    .toSorted((a, b) => preference(b) - preference(a))
    .slice(0, 2);

  const embedded = file.probe.subtitles
    .filter((track) => !track.forced && (burnableText(track.codec) || track.kind === "bitmap"))
    .toSorted(
      (a, b) =>
        Number(a.kind === "bitmap") - Number(b.kind === "bitmap") || preference(b) - preference(a),
    )
    .at(0);

  const reads = sidecars.map((track) => readSidecar(track, durationMs));

  if (embedded !== undefined) {
    reads.push(
      embedded.kind === "bitmap"
        ? readPackets(file, embedded.index, durationMs)
        : readEmbeddedText(file, embedded.index, embedded.codec, durationMs, episode),
    );
  }

  const tracks = yield* Effect.forEach(
    reads,
    (read) => read.pipe(Effect.timeout(timeout), Effect.option),
    { concurrency: 2 },
  );

  return tracks.flatMap(Option.toArray);
});

/** Apply already-read subtitle tracks to `candidates`, shortening credits before returning dialogue. */
export const applySubtitleTracks = (
  file: CheckedMediaFile,
  tracks: ReadonlyArray<ReadonlyArray<Cue>>,
  durationMs: number,
  episode: boolean,
  candidates: ReadonlyArray<MediaSegment>,
): ReadonlyArray<MediaSegment> => {
  const first = file.probe.chapters[0];

  const chapterEndMs =
    file.probe.unsafeChapters !== true && first?.startSeconds === 0
      ? Math.round(first.endSeconds * 1000)
      : undefined;

  return subtitleCandidates(tracks, durationMs, episode, candidates, chapterEndMs);
};

/**
 * Add subtitle evidence and shorten credits before returning dialogue. Only
 * paths checked by the resolver are opened. Unreadable tracks supply no cues.
 */
export const detectSubtitles = Effect.fn("Segments.detectSubtitles")(function* (
  file: CheckedMediaFile,
  durationMs: number,
  episode: boolean,
  candidates: ReadonlyArray<MediaSegment>,
): Effect.fn.Return<
  ReadonlyArray<MediaSegment>,
  never,
  MediaTools.Service | FileSystem.FileSystem | MediaConfig.Service
> {
  const tracks = yield* readSubtitleTracks(file, durationMs, episode);

  return applySubtitleTracks(file, tracks, durationMs, episode, candidates);
});
