import type { MediaSegment } from "@lar-media/contracts/segments";
import { Duration, Effect, FileSystem, Option } from "effect";

import * as MediaConfig from "../media-config.ts";
import * as MediaTools from "../media/media-tools.ts";
import type { CheckedMediaFile, CheckedSidecar } from "../playback/file-resolver.ts";
import { burnableText, readWithin, textStyle } from "../subtitles/burned-text.ts";
import { type Cue, parseAss, subtitleCandidates } from "./subtitles-cues.ts";

// Keep at most two sidecars and one embedded stream. Each embedded extraction
// can read the entire video even when no audio or video is decoded.
const MAX_BYTES = 4 * 1024 * 1024;

const INPUT_OPTIONS = [
  "-v",
  "error",
  "-max_alloc",
  String(MAX_BYTES * 8),
  "-protocol_whitelist",
  "file",
];

const CONTAINERS = ["-format_whitelist", "matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,avi,mpegts,mpeg"];

const readText = Effect.fnUntraced(function* (
  input: ReadonlyArray<string>,
  stream: string,
  codec: string,
  durationMs: number,
) {
  const tools = yield* MediaTools.Service;

  const running = yield* tools.startFfmpegPiped([
    "-nostdin",
    ...INPUT_OPTIONS,
    ...input,
    "-map",
    stream,
    "-c:s",
    textStyle(codec) === "styled" ? "copy" : "ass",
    "-f",
    "ass",
    "pipe:3",
  ]);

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

  const listing = yield* tools.ffprobeUntil(
    [
      ...INPUT_OPTIONS,
      ...CONTAINERS,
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
        : readText(
            [...CONTAINERS, "-i", file.path],
            "0:" + String(embedded.index),
            embedded.codec,
            durationMs,
          ),
    );
  }

  const tracks = yield* Effect.forEach(reads, (read) =>
    read.pipe(Effect.timeout(timeout), Effect.option),
  );

  const first = file.probe.chapters[0];

  const chapterEndMs =
    file.probe.unsafeChapters !== true && first?.startSeconds === 0
      ? Math.round(first.endSeconds * 1000)
      : undefined;

  return subtitleCandidates(
    tracks.flatMap(Option.toArray),
    durationMs,
    episode,
    candidates,
    chapterEndMs,
  );
});
