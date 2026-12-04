/**
 * How a stream on Auto fits its connection: what a stream asks of the link (its demand), what a
 * playback session learns of its connection when a stream stands still, and the quality a
 * negotiation then asks the decision for. Pure: the negotiator keeps each session's `Learned` and
 * changes it only through `learn`.
 *
 * The speed is never read from how fast the service wrote: socket buffers on the way to a proxy
 * absorb megabytes, so a segment the client took 21 s to fetch can leave the service in one. A
 * starved player asks for the next segment as soon as it has the last, so the time from one
 * segment's answer to the next segment's request is what the client took to fetch it, read where
 * no buffer distorts it. When the service finished writing a segment says only whether the next
 * request came too early to follow it: that moment is never later than the client's last byte.
 */
import type { PlaybackQuality } from "@lar-media/contracts/media-playback";
import { BitsPerSecond } from "@lar-media/contracts/units";
import { Data } from "effect";

import type { MediaProbe } from "../media/media-probe.ts";
import { audioBitrate, PEAK_SHARE } from "./hls-variant.ts";
import { PlaybackPlan, VideoPlan } from "./playback-decision.ts";
import { tableBitrate } from "./video-pipeline.ts";
import type { OutputCodec } from "./video-ops.ts";

/** How much of a stalled stream's demand the session's limit keeps. */
export const STALL_SHARE = 0.6;

/** How much of the connection's speed a stream may ask. */
export const SPEED_SHARE = 0.7;

/** The fewest bytes of finished segments a speed rests on. */
export const ESTIMATE_BYTES = 1_000_000;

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
 * The least share of a rung's table bitrate (`tableBitrate`) an encode of that height may run at:
 * a rung fits a bitrate of at least this much of its table rate, and the encoder then runs it at
 * that bitrate.
 */
export const RUNG_SHARE = 0.75;

/**
 * The least video bitrate an answer on Auto asks for: a connection slower than the lowest rung at
 * this rate still gets that rung rather than a refusal.
 */
export const LOWEST_BITRATE = 1_000_000;

/** A playback the service delivered: the file's own bytes, or an HLS stream. */
export type Delivered = Extract<PlaybackPlan, { readonly _tag: "Direct" | "Hls" }>;

/**
 * The bits per second `delivered` asks of the link at its peak, for `probe` of a file of
 * `sizeBytes`. An encode asks its bitrate times the peak a segment may reach over it, plus its
 * audio, which is what an HDR encode's playlist states. For direct play or a copy only the file's
 * average is known, so it asks that average times the same peak share. None for a file whose
 * average cannot be read.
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

/** How a request for a part of a stream was answered so far. Times are epoch milliseconds. */
export type PartAnswer = Data.TaggedEnum<{
  /** The service still waits for the part. */
  Waiting: {};
  /** The part was ready, its `bytes` began to go out at `at`, and the service still writes them. */
  Sending: { readonly at: number; readonly bytes: number };
  /** The part's `bytes` began to go out at `at`, and the service finished writing them at `writtenAt`. */
  Sent: { readonly at: number; readonly bytes: number; readonly writtenAt: number };
  /**
   * The part's `bytes` began to go out at `at`, and the service stopped writing them at `cutAt`
   * before the end, as when the player left.
   */
  Cut: { readonly at: number; readonly bytes: number; readonly cutAt: number };
  /** The request ended at `at` without the part, as when it waited too long or the player left. */
  Failed: { readonly at: number };
}>;

/** Constructors and matchers for `PartAnswer`. */
export const PartAnswer = Data.taggedEnum<PartAnswer>();

/**
 * A part of an HLS stream a player asks for: its init segment, or the media segment `index` of the
 * stream's generation `generation`.
 */
export type Part = Data.TaggedEnum<{
  Init: {};
  Segment: { readonly generation: number; readonly index: number };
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

/** Whether `later` asks for the segment after `earlier`'s, in the same generation. */
const follows = (earlier: PartRequest, later: PartRequest): boolean =>
  Part.$is("Segment")(earlier.part) &&
  Part.$is("Segment")(later.part) &&
  later.part.generation === earlier.part.generation &&
  later.part.index === earlier.part.index + 1;

/** When the service stopped answering with `answer`: never yet while it waits or still writes. */
const endOf = (answer: PartAnswer): number =>
  PartAnswer.$match(answer, {
    Waiting: () => Number.POSITIVE_INFINITY,
    Sending: () => Number.POSITIVE_INFINITY,
    Sent: ({ writtenAt }) => writtenAt,
    Cut: ({ cutAt }) => cutAt,
    Failed: ({ at }) => at,
  });

/** `bytes` over `millis` in bits per second; none for no time. */
const rateOf = (bytes: number, millis: number): number | undefined =>
  millis > 0 ? (bytes * 8 * 1000) / millis : undefined;

/**
 * The most the latest segment's request says of the link at `now`: its answer began at `at` and
 * the player had not asked for the next segment by `now`, or by when its writing was cut, so it had
 * not received all of its bytes in that time. An upper bound, not a measurement.
 */
const inFlightBound = (latest: PartRequest, now: number): number | undefined =>
  Part.$is("Segment")(latest.part)
    ? PartAnswer.$match(latest.answer, {
        Waiting: () => undefined,
        Sending: ({ at, bytes }) => rateOf(bytes, now - at),
        Sent: ({ at, bytes }) => rateOf(bytes, now - at),
        Cut: ({ at, bytes, cutAt }) => rateOf(bytes, cutAt - at),
        Failed: () => undefined,
      })
    : undefined;

/**
 * The link's speed as `requests` (arrival order) show it at `now`, read from their latest run: the
 * segments of one generation, each asked for after the one before it, that end at the latest
 * request. A starved player asks for the next segment as soon as it has the last, so a finished
 * segment's bytes over the time from its answer to the next request is the rate it came at; the
 * run's finished segments give that rate when they carry `ESTIMATE_BYTES`. The run's latest segment,
 * not followed by `now`, caps it at the most its bytes allow (`inFlightBound`), and alone stands for
 * it when no segment finished: then the speed is only an upper bound.
 *
 * None when a request in the run arrived before the service stopped answering the one before it,
 * as the player then fetches segments in parallel and the gaps mean nothing, and when the run shows
 * neither a rate nor a bound.
 */
export const estimateOf = (
  requests: ReadonlyArray<PartRequest>,
  now: number,
): BitsPerSecond | undefined => {
  const latest = requests.at(-1);

  if (latest === undefined) return undefined;

  let bytes = 0;
  let millis = 0;

  for (let later = requests.length - 1; later > 0; later -= 1) {
    const next = requests[later];
    const earlier = requests[later - 1];

    if (next === undefined || earlier === undefined || !follows(earlier, next)) break;

    if (next.arrivedAt < endOf(earlier.answer)) return undefined;

    if (!PartAnswer.$is("Sent")(earlier.answer)) break;

    bytes += earlier.answer.bytes;
    millis += next.arrivedAt - earlier.answer.at;
  }

  const speed = lower(
    bytes >= ESTIMATE_BYTES ? rateOf(bytes, millis) : undefined,
    inFlightBound(latest, now),
  );

  return speed === undefined ? undefined : bitsPerSecond(speed);
};

/**
 * Whether the latest of `requests` stood still on the service at `now` rather than on the
 * connection: it waited at least `ENCODER_WAIT_MS` for its part and still waits, ended without it,
 * or waited longer than the time since its answer began. A request that waited a second and then
 * spent half a minute arriving stood still on the connection.
 */
const waitedOnService = (requests: ReadonlyArray<PartRequest>, now: number): boolean => {
  const latest = requests.at(-1);

  if (latest === undefined) return false;

  const waited = (until: number) => until - latest.arrivedAt >= ENCODER_WAIT_MS;

  const outwaited = ({ at }: { readonly at: number }) =>
    waited(at) && at - latest.arrivedAt > now - at;

  return PartAnswer.$match(latest.answer, {
    Waiting: () => waited(now),
    Sending: outwaited,
    Sent: outwaited,
    Cut: outwaited,
    Failed: ({ at }) => waited(at),
  });
};

/** What a playback session has learned about its connection. A new session knows nothing. */
export interface Learned {
  /**
   * The most a later answer in the session may ask of the connection: the lowest, over the
   * session's stalls, of the stalled stream's demand times `STALL_SHARE` and the speed its requests
   * showed times `SPEED_SHARE`. It only ever falls.
   */
  readonly limit: BitsPerSecond | undefined;
  /** The speed the latest stall whose requests showed one gave (`estimateOf`), for display. */
  readonly estimate: BitsPerSecond | undefined;
}

/** What a session knows before any stall. */
export const NOTHING_LEARNED: Learned = {
  limit: undefined,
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
 * What a session knows after `report`. A stall lowers the limit to the stalled stream's demand
 * times `STALL_SHARE`, and to the speed its requests show times `SPEED_SHARE`, whichever is lower,
 * and never raises it. A stall changes nothing when its stream's latest request stood still on the
 * service (`waitedOnService`), or when the player never asked for a segment of it, as it then stood
 * still on something else, such as a retried negotiation. A plain report changes nothing.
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
        (waitedOnService(requests, now) ||
          !requests.some((request) => Part.$is("Segment")(request.part)))
      ) {
        return learned;
      }

      const estimate = requests === undefined ? undefined : estimateOf(requests, now);

      const limit = lower(
        demand === undefined ? undefined : demand * STALL_SHARE,
        estimate === undefined ? undefined : estimate * SPEED_SHARE,
      );

      return {
        limit: lower(learned.limit, limit === undefined ? undefined : bitsPerSecond(limit)),
        estimate: estimate ?? learned.estimate,
      };
    },
  });

/** What a playback session learned of its connection, and when it last negotiated on Auto. */
export interface Remembered {
  readonly learned: Learned;
  /** In epoch milliseconds. */
  readonly at: number;
}

/** How long a session's learned connection is kept after its last negotiation on Auto. */
export const LEARNED_FOR_MS = 24 * 60 * 60 * 1000;

/** The most sessions whose learned connections are kept. */
export const LEARNED_SESSIONS = 1000;

/**
 * What session `id` knows after `report` at `now`, and the sessions kept after it, in `all`'s
 * order: the order they last negotiated on Auto, longest idle first. Sessions idle for
 * `LEARNED_FOR_MS` are forgotten before `id`'s is read, past `LEARNED_SESSIONS` the longest idle
 * ones too, and a session that knows nothing is not kept.
 */
export const remember = <Id>(
  all: ReadonlyMap<Id, Remembered>,
  id: Id,
  report: Report,
  now: number,
): readonly [Learned, ReadonlyMap<Id, Remembered>] => {
  const current = [...all].filter(([, entry]) => now - entry.at < LEARNED_FOR_MS);

  const learned = learn(
    current.find(([key]) => key === id)?.[1].learned ?? NOTHING_LEARNED,
    report,
  );

  const others = current.filter(([key]) => key !== id);

  const kept: ReadonlyArray<readonly [Id, Remembered]> =
    learned.limit === undefined && learned.estimate === undefined
      ? others
      : [...others, [id, { learned, at: now }]];

  return [learned, new Map(kept.slice(-LEARNED_SESSIONS))];
};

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
 * encoder's table gives no more than that bitrate over `RUNG_SHARE`, else the lowest. The encoder
 * runs the rung at that bitrate when its table gives more. A copy or direct play passes only when
 * the file's average is within the bitrate, so its demand stays under `limit` too.
 */
export const qualityWithin = (limit: BitsPerSecond, encoding: Encoding): PlaybackQuality => {
  const maxBitrate = Math.max(
    LOWEST_BITRATE,
    Math.ceil((limit - encoding.audioBitrate) / PEAK_SHARE) - 1,
  );

  const maxHeight =
    RUNG_HEIGHTS.find(
      (height) => tableBitrate(height, encoding.codec) * RUNG_SHARE <= maxBitrate,
    ) ?? LOWEST_HEIGHT;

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
