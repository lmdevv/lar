/**
 * Reads display intervals from embedded bitmap subtitle streams (Blu-ray PGS and DVD VobSub) so
 * they can act as reference timing tracks alongside embedded text tracks. Uses bounded `ffprobe`
 * packet inspection without decoding video or rasterizing bitmaps.
 */
import { Effect } from "effect";

import * as MediaConfig from "../media-config.ts";
import * as MediaTools from "../media/media-tools.ts";
import type { CheckedMediaFile } from "../playback/file-resolver.ts";
import type { Line } from "./timing-fit.ts";

/** Maximum bytes of `ffprobe` packet listing read from one bitmap subtitle stream. */
const MAX_PACKET_LISTING_BYTES = 2 * 1024 * 1024;

/** Fallback cue duration when a bitmap stream omits both explicit duration and clear packets. */
const DEFAULT_BITMAP_CUE_MS = 2500;

/** Maximum plausible duration for one bitmap cue (filters bogus UINT32_MAX MKV VobSub durations). */
const MAX_BITMAP_CUE_MS = 12_000;

/** PGS display sets often arrive across multiple segments within a single video frame (< 50 ms). */
const PGS_DISPLAY_SET_WINDOW_MS = 50;

/** Blu-ray PGS clear display sets carry only a composition header (~11–64 bytes). */
const PGS_CLEAR_PACKET_MAX_BYTES = 64;

/** One raw bitmap subtitle packet read from `ffprobe`. */
export interface RawBitmapPacket {
  readonly ptsSeconds: number;
  readonly durationSeconds: number | null;
  readonly sizeBytes: number | null;
}

interface NormalizedBitmapPacket {
  readonly startMs: number;
  readonly durationMs: number | null;
  readonly sizeBytes: number | null;
}

/**
 * Coalesces consecutive PGS segment packets belonging to the same display set (arriving within
 * `PGS_DISPLAY_SET_WINDOW_MS` with unknown durations) so multi-segment Blu-ray `.m2ts` packets
 * have the same summed display/clear sizes as single-packet MKV PGS display sets.
 */
const coalescePgsDisplaySets = (
  packets: ReadonlyArray<NormalizedBitmapPacket>,
): ReadonlyArray<NormalizedBitmapPacket> => {
  const coalesced: Array<{
    readonly startMs: number;
    readonly durationMs: number | null;
    sizeBytes: number | null;
  }> = [];

  for (const packet of packets) {
    const current = coalesced.at(-1);

    if (
      current !== undefined &&
      current.durationMs === null &&
      packet.durationMs === null &&
      packet.startMs - current.startMs < PGS_DISPLAY_SET_WINDOW_MS
    ) {
      if (packet.sizeBytes !== null) {
        current.sizeBytes = (current.sizeBytes ?? 0) + packet.sizeBytes;
      }
    } else {
      coalesced.push({
        startMs: packet.startMs,
        durationMs: packet.durationMs,
        sizeBytes: packet.sizeBytes,
      });
    }
  }

  return coalesced;
};

/**
 * Converts raw bitmap subtitle packets (Blu-ray PGS display/clear pairs or DVD VobSub SPUs) into
 * sorted timeline intervals relative to `startOffsetSeconds`.
 */
export const bitmapPacketsToLines = (
  packets: ReadonlyArray<RawBitmapPacket>,
  startOffsetSeconds = 0,
  codec = "",
): ReadonlyArray<Line> => {
  const normalized: ReadonlyArray<NormalizedBitmapPacket> = packets
    .flatMap((packet): ReadonlyArray<NormalizedBitmapPacket> => {
      if (!Number.isFinite(packet.ptsSeconds)) return [];

      const rawStartMs = Math.round((packet.ptsSeconds - startOffsetSeconds) * 1000);

      if (rawStartMs < 0) return [];

      const startMs = rawStartMs === 0 ? 0 : rawStartMs;

      const rawDurationMs =
        packet.durationSeconds !== null &&
        Number.isFinite(packet.durationSeconds) &&
        packet.durationSeconds > 0
          ? Math.round(packet.durationSeconds * 1000)
          : null;

      // Treat non-positive or unbounded packet durations (e.g. UINT32_MAX ms from MKV VobSub) as unknown.
      const durationMs =
        rawDurationMs !== null && rawDurationMs > 0 && rawDurationMs <= MAX_BITMAP_CUE_MS
          ? rawDurationMs
          : null;

      return [{ startMs, durationMs, sizeBytes: packet.sizeBytes }];
    })
    .toSorted((a, b) => a.startMs - b.startMs);

  const isPgs = codec.toLowerCase().includes("pgs");
  const events = isPgs ? coalescePgsDisplaySets(normalized) : normalized;
  const intervals: Array<Line> = [];
  let openStartMs: number | null = null;

  for (const packet of events) {
    if (packet.durationMs !== null) {
      if (openStartMs !== null) {
        const endMs = Math.min(packet.startMs, openStartMs + DEFAULT_BITMAP_CUE_MS);

        if (endMs > openStartMs) intervals.push({ startMs: openStartMs, endMs });
        openStartMs = null;
      }

      intervals.push({ startMs: packet.startMs, endMs: packet.startMs + packet.durationMs });
      continue;
    }

    const isClearBySize =
      isPgs && packet.sizeBytes !== null && packet.sizeBytes <= PGS_CLEAR_PACKET_MAX_BYTES;

    if (openStartMs !== null) {
      if (
        isClearBySize ||
        (packet.sizeBytes === null && isPgs && packet.startMs - openStartMs <= MAX_BITMAP_CUE_MS)
      ) {
        const endMs = Math.min(packet.startMs, openStartMs + MAX_BITMAP_CUE_MS);

        if (endMs > openStartMs) intervals.push({ startMs: openStartMs, endMs });
        openStartMs = null;
      } else {
        const endMs = Math.min(packet.startMs, openStartMs + DEFAULT_BITMAP_CUE_MS);

        if (endMs > openStartMs) intervals.push({ startMs: openStartMs, endMs });
        openStartMs = packet.startMs;
      }
    } else if (!isClearBySize) {
      openStartMs = packet.startMs;
    }
  }

  if (openStartMs !== null) {
    intervals.push({ startMs: openStartMs, endMs: openStartMs + DEFAULT_BITMAP_CUE_MS });
  }

  return intervals;
};

/** Parses `ffprobe -of compact=p=0 -show_entries packet=pts_time,duration_time,size` output. */
export const parseCompactBitmapPackets = (listing: string): ReadonlyArray<RawBitmapPacket> => {
  const packets: Array<RawBitmapPacket> = [];

  for (const line of listing.split("\n")) {
    const trimmed = line.trim();

    if (trimmed === "") continue;

    let ptsSeconds: number | null = null;
    let durationSeconds: number | null = null;
    let sizeBytes: number | null = null;

    for (const part of trimmed.split("|")) {
      const eq = part.indexOf("=");

      if (eq === -1) continue;

      const key = part.slice(0, eq);
      const raw = part.slice(eq + 1);

      if (raw === "" || raw === "N/A") continue;

      const parsed = Number(raw);

      if (!Number.isFinite(parsed)) continue;

      if (key === "pts_time") ptsSeconds = parsed;
      else if (key === "duration_time") durationSeconds = parsed;
      else if (key === "size") sizeBytes = parsed;
    }

    if (ptsSeconds !== null) {
      packets.push({ ptsSeconds, durationSeconds, sizeBytes });
    }
  }

  return packets;
};

/**
 * Extracts bounded display intervals from an embedded bitmap subtitle track (VobSub or PGS) in
 * `file`. Returns an empty array if `ffprobe` fails, times out, or exceeds the packet-listing cap.
 */
export const readBitmapLines = Effect.fn("Sync.readBitmapLines")(function* (
  file: CheckedMediaFile,
  streamIndex: number,
  codec: string,
): Effect.fn.Return<ReadonlyArray<Line>, never, MediaTools.Service | MediaConfig.Service> {
  const tools = yield* MediaTools.Service;
  const config = yield* MediaConfig.Service;

  const listing = yield* tools
    .ffprobeUntil(
      [
        "-v",
        "error",
        "-protocol_whitelist",
        "file",
        "-select_streams",
        String(streamIndex),
        "-show_entries",
        "packet=pts_time,duration_time,size",
        "-of",
        "compact=p=0",
        file.path,
      ],
      (text) => text.length >= MAX_PACKET_LISTING_BYTES,
      { timeout: config.fileScanTimeout },
    )
    .pipe(Effect.catchTag("MediaToolFailed", () => Effect.succeed("")));

  if (listing === "" || listing.length >= MAX_PACKET_LISTING_BYTES) return [];

  return bitmapPacketsToLines(parseCompactBitmapPackets(listing), file.probe.startSeconds, codec);
});
