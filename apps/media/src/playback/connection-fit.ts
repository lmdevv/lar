/**
 * How a stream on Auto fits its connection: what a stream asks of the link (its demand), what a
 * playback session learns of its connection when a stream stands still, and the quality a
 * negotiation then asks the decision for. Pure: the negotiator keeps each session's `Learned` and
 * changes it only through `learn`.
 *
 * Nothing here reads the server's send timing: socket buffers on the way to a proxy absorb
 * megabytes, so a segment the client took 21 s to fetch can leave the service in one. A starved
 * player asks for the next segment as soon as it has the last, so the time from one segment's
 * answer to the next segment's request is what the client took to fetch it, read where no buffer
 * distorts it.
 */
import type { PlaybackQuality } from "@lar-media/contracts/media-playback";
import { BitsPerSecond } from "@lar-media/contracts/units";
import { Data } from "effect";

import type { MediaProbe } from "../media/media-probe.ts";
import { audioBitrate, PEAK_SHARE } from "./hls-variant.ts";
import { PlaybackPlan, VideoPlan } from "./playback-decision.ts";
import { tableBitrate } from "./video-pipeline.ts";
import type { OutputCodec } from "./video-ops.ts";

/** How much of a stalled stream's demand the session's ceiling keeps. */
export const STALL_SHARE = 0.6;

/** How much of the measured speed a stream may ask. */
export const SPEED_SHARE = 0.7;

/** The fewest segment-to-segment gaps an estimate rests on. */
const ESTIMATE_GAPS = 2;

/** The fewest bytes an estimate rests on. */
const ESTIMATE_BYTES = 1_000_000;

/**
 * How long a request may wait for its segment before the wait is the encoder's: opening the
 * segment's files and scheduling take milliseconds.
 */
export const ENCODER_WAIT_MS = 1000;

/** The shortest picture an answer on Auto asks for, in lines. */
const LOWEST_HEIGHT = 480;

/** The picture heights an answer on Auto steps down through, tallest first. */
export const RUNG_HEIGHTS: ReadonlyArray<number> = [2160, 1440, 1080, 720, LOWEST_HEIGHT];

/**
 * The least video bitrate an answer on Auto asks for: a connection slower than the lowest rung at
 * this rate still gets that rung rather than a refusal.
 */
export const LOWEST_BITRATE = 1_000_000;

/** A playback the service delivered: the file's own bytes, or an HLS stream. */
export type Delivered = Extract<PlaybackPlan, { readonly _tag: "Direct" | "Hls" }>;

/**
 * The bits per second `delivered` asks of the link at its peak, for `probe` of a file of
 * `sizeBytes`. An encode asks what its playlist promises: its bitrate times the peak a segment may
 * reach over it, plus its audio. For direct play or a copy only the file's average is known, so it
 * asks that average times the same peak share. None for a file whose average cannot be read.
 */
export const demandOf = (
  delivered: Delivered,
  probe: MediaProbe,
  sizeBytes: number,
): BitsPerSecond | undefined => {
  if (PlaybackPlan.$is("Hls")(delivered) && VideoPlan.$is("Encode")(delivered.video)) {
    const audio = delivered.audio;
    const track = "index" in audio ? probe.audio.find((t) => t.index === audio.index) : undefined;

    return bitsPerSecond(
      delivered.video.output.bitrate * PEAK_SHARE + audioBitrate(delivered.audio, track),
    );
  }

  const average =
    probe.bitRate ??
    (probe.durationSeconds > 0 ? (sizeBytes * 8) / probe.durationSeconds : undefined);

  return average === undefined ? undefined : bitsPerSecond(average * PEAK_SHARE);
};

/** How a request for a part of a stream was answered so far. */
export type PartAnswer = Data.TaggedEnum<{
  /** The service still waits for the part. */
  Waiting: {};
  /** The part was ready, and its `bytes` began to go out at `at`, in epoch milliseconds. */
  Sent: { readonly at: number; readonly bytes: number };
  /** The request ended at `at` without the part, as when it waited too long or the player left. */
  Failed: { readonly at: number };
}>;

/** Constructors and matchers for `PartAnswer`. */
export const PartAnswer = Data.taggedEnum<PartAnswer>();

/** A part of an HLS stream a player asks for: its init segment, or the media segment `index`. */
export type Part = Data.TaggedEnum<{
  Init: {};
  Segment: { readonly index: number };
}>;

/** Constructors and matchers for `Part`. */
export const Part = Data.taggedEnum<Part>();

/** One request a player made for a part of a stream. */
export interface PartRequest {
  readonly part: Part;
  /** When the request arrived, in epoch milliseconds. */
  readonly arrivedAt: number;
  readonly answer: PartAnswer;
}

/**
 * The link's speed as `requests` (arrival order) show it, from their last run of consecutive
 * segments: the bytes of each segment whose successor was asked for, over the time from each one's
 * answer to the request for the next. None with fewer than `ESTIMATE_GAPS` gaps or
 * `ESTIMATE_BYTES` bytes behind it.
 */
export const estimateOf = (requests: ReadonlyArray<PartRequest>): BitsPerSecond | undefined => {
  let gaps = 0;
  let bytes = 0;
  let millis = 0;

  for (let later = requests.length - 1; later > 0; later -= 1) {
    const next = requests[later];
    const earlier = requests[later - 1];
    const answer = earlier?.answer;

    const followed =
      next !== undefined &&
      earlier !== undefined &&
      answer !== undefined &&
      PartAnswer.$is("Sent")(answer) &&
      Part.$is("Segment")(earlier.part) &&
      Part.$is("Segment")(next.part) &&
      next.part.index === earlier.part.index + 1 &&
      next.arrivedAt >= answer.at;

    if (followed) {
      gaps += 1;
      bytes += answer.bytes;
      millis += next.arrivedAt - answer.at;
    } else if (gaps > 0) {
      break;
    }
  }

  return gaps < ESTIMATE_GAPS || bytes < ESTIMATE_BYTES || millis <= 0
    ? undefined
    : bitsPerSecond((bytes * 8 * 1000) / millis);
};

/**
 * Whether the latest of `requests` waited on the encoder at `now`: it still waits, or waited before
 * its answer, at least `ENCODER_WAIT_MS`. A player that stood still then was starved by the
 * service, not by its connection.
 */
const waitedOnEncoder = (requests: ReadonlyArray<PartRequest>, now: number): boolean => {
  const latest = requests.at(-1);

  if (latest === undefined) return false;

  const answeredAt = PartAnswer.$match(latest.answer, {
    Waiting: () => now,
    Sent: ({ at }) => at,
    Failed: ({ at }) => at,
  });

  return answeredAt - latest.arrivedAt >= ENCODER_WAIT_MS;
};

/** What a playback session has learned about its connection. A new session knows nothing. */
export interface Learned {
  /**
   * The lowest demand that stood still in the session, times `STALL_SHARE`: no later answer in the
   * session asks this much or more.
   */
  readonly ceiling: BitsPerSecond | undefined;
  /** The link's speed, as last measured from a stalled stream's segment requests. */
  readonly estimate: BitsPerSecond | undefined;
}

/** What a session knows before any stall. */
export const NOTHING_LEARNED: Learned = {
  ceiling: undefined,
  estimate: undefined,
};

/** How the player fetched the stream a stalled request replaces. */
export type Fetched = Data.TaggedEnum<{
  /** By byte ranges of the file: direct play, whose requests the service does not log. */
  Direct: {};
  /** As an HLS stream, whose latest init and segment requests are `requests`, in arrival order. */
  Hls: { readonly requests: ReadonlyArray<PartRequest> };
}>;

/** Constructors and matchers for `Fetched`. */
export const Fetched = Data.taggedEnum<Fetched>();

/** What a negotiation on Auto reports of the stream it replaces. */
export type Report = Data.TaggedEnum<{
  /** A first request, or one replacing a stream for another reason than a stall. */
  Plain: {};
  /**
   * The stream it replaces stood still for want of data: that stream's `demand` (none when not
   * known), how it was fetched, and the time of the report, in epoch milliseconds.
   */
  Stalled: {
    readonly demand: BitsPerSecond | undefined;
    readonly fetched: Fetched;
    readonly now: number;
  };
}>;

/** Constructors and matchers for `Report`. */
export const Report = Data.taggedEnum<Report>();

/**
 * What a session knows after `report`. A stall lowers the ceiling to the stalled stream's demand
 * times `STALL_SHARE` and keeps a new estimate when its requests give one. A stall changes nothing
 * when its stream's latest request waited on the encoder, or when the player never asked for a
 * segment of it, as it then stood still on something else, such as a retried negotiation. A plain
 * report changes nothing, so a session never steps back up.
 */
export const learn = (learned: Learned, report: Report): Learned =>
  Report.$match(report, {
    Plain: () => learned,
    Stalled: ({ demand, fetched, now }) => {
      const requests = Fetched.$match(fetched, {
        Direct: () => undefined,
        Hls: (hls) => hls.requests,
      });

      if (
        requests !== undefined &&
        (waitedOnEncoder(requests, now) ||
          !requests.some((request) => Part.$is("Segment")(request.part)))
      ) {
        return learned;
      }

      return {
        ceiling:
          demand === undefined
            ? learned.ceiling
            : lower(learned.ceiling, bitsPerSecond(demand * STALL_SHARE)),
        estimate: (requests === undefined ? undefined : estimateOf(requests)) ?? learned.estimate,
      };
    },
  });

/**
 * The most an answer may ask of the session's connection: the lower of its ceiling and its
 * estimate times `SPEED_SHARE`; none while nothing is learned.
 */
export const limitOf = (learned: Learned): BitsPerSecond | undefined =>
  lower(
    learned.ceiling,
    learned.estimate === undefined ? undefined : bitsPerSecond(learned.estimate * SPEED_SHARE),
  );

/** What the stream an answer starts would send besides its picture, and in which codec. */
export interface Encoding {
  /** The bits per second its audio counts for (`audioBitrate`). */
  readonly audioBitrate: number;
  /** The codec an encode would most likely use, which picks the height its bitrate allows. */
  readonly codec: OutputCodec;
}

/**
 * The quality that keeps an answer under `limit`: a bitrate whose peak, with the audio, stays
 * under it, never below `LOWEST_BITRATE`, and the tallest of `RUNG_HEIGHTS` whose encode the
 * encoder's table gives no more than that bitrate, else the lowest. A copy or direct play passes
 * only when the file's average is within the bitrate, so its demand stays under `limit` too.
 */
export const qualityWithin = (limit: BitsPerSecond, encoding: Encoding): PlaybackQuality => {
  const maxBitrate = Math.max(
    LOWEST_BITRATE,
    Math.ceil((limit - encoding.audioBitrate) / PEAK_SHARE) - 1,
  );

  const maxHeight =
    RUNG_HEIGHTS.find((height) => tableBitrate(height, encoding.codec) <= maxBitrate) ??
    LOWEST_HEIGHT;

  return { maxHeight, maxBitrate };
};

/** The tighter of two qualities, field by field; `viewer`, a cap the viewer chose, may be none. */
export const tighter = (
  viewer: PlaybackQuality | undefined,
  fitted: PlaybackQuality,
): PlaybackQuality => ({
  maxHeight: lower(viewer?.maxHeight, fitted.maxHeight),
  maxBitrate: lower(viewer?.maxBitrate, fitted.maxBitrate),
});

/** The lower of two values, either of which may be absent. */
const lower = <A extends number>(a: A | undefined, b: A | undefined): A | undefined =>
  a === undefined ? b : b === undefined ? a : a < b ? a : b;

/** `value` as whole bits per second, at least one. */
const bitsPerSecond = (value: number): BitsPerSecond =>
  BitsPerSecond.make(Math.max(1, Math.round(value)));
