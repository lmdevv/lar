import { assert, describe, it } from "@effect/vitest";
import type { ClientCapabilities } from "@lar-media/contracts/media-playback";
import { BitsPerSecond } from "@lar-media/contracts/units";
import { Schema } from "effect";

import type { AudioTrack, MediaProbe, VideoStream } from "../media/media-probe.ts";
import { verifiedFor } from "../testing/capability-snapshots.ts";
import {
  demandOf,
  ENCODER_WAIT_MS,
  ESTIMATE_BYTES,
  estimateOf,
  Fetched,
  type Learned,
  learn,
  LEARNED_FOR_MS,
  LEARNED_SESSIONS,
  LOWEST_BITRATE,
  NOTHING_LEARNED,
  Part,
  PartAnswer,
  type PartRequest,
  qualityWithin,
  remember,
  type Remembered,
  Report,
  RUNG_HEIGHTS,
  RUNG_SHARE,
  SPEED_SHARE,
  STALL_SHARE,
  tighter,
} from "./connection-fit.ts";
import { audioBitrate } from "./hls-variant.ts";
import { AudioPlan, decidePlayback, PlaybackPlan, VideoPlan } from "./playback-decision.ts";
import { tableBitrate } from "./video-pipeline.ts";

const bps = (value: number): BitsPerSecond => BitsPerSecond.make(value);

const hevc4k: VideoStream = {
  index: 0,
  codec: "hevc",
  profile: "Main",
  level: 153,
  bitDepth: 8,
  width: 3840,
  height: 2160,
  dynamicRange: "sdr",
  frameRate: 24,
};

const eac3: AudioTrack = { index: 1, codec: "eac3", channels: 6, default: true };

/** A 4K HEVC Matroska file with E-AC-3, 10 minutes long unless said, averaging `bitRate`. */
const film = (bitRate: number | undefined, durationSeconds = 600): MediaProbe => ({
  container: "mkv",
  formatName: "matroska,webm",
  durationSeconds,
  startSeconds: 0,
  bitRate,
  video: hevc4k,
  audio: [eac3],
  subtitles: [],
  chapters: [],
});

/** A phone on HLS that plays H.264 and HEVC, with AAC and AC-3 only. */
const phone: ClientCapabilities = {
  containers: ["mp4"],
  videoCodecs: [{ codec: "h264", maxLevel: 52 }, { codec: "hevc" }],
  audioCodecs: [{ codec: "aac" }, { codec: "ac3", maxChannels: 6 }],
  maxWidth: 3840,
  maxHeight: 2160,
  hls: true,
  mse: false,
};

/** One request on a timeline: its answer began at `at` and the player had all of it at `end`. */
interface Timed {
  readonly part: Part;
  readonly arrivedAt: number;
  readonly at: number;
  readonly bytes: number;
  readonly end: number;
}

/**
 * The requests of `timeline` as the service sees them at `now`: those that arrived by then, each
 * still waiting, being written, or written. The service finishes writing a segment no later than
 * the player has it, so it is written at `end` at the latest.
 */
const seenAt = (timeline: ReadonlyArray<Timed>, now: number): ReadonlyArray<PartRequest> =>
  timeline.flatMap(({ part, arrivedAt, at, bytes, end }) =>
    arrivedAt > now
      ? []
      : [
          {
            part,
            arrivedAt,
            answer:
              now < at
                ? PartAnswer.Waiting()
                : now < end
                  ? PartAnswer.Sending({ at, bytes })
                  : PartAnswer.Sent({ at, bytes, writtenAt: end }),
          },
        ],
  );

/**
 * A starved player fetching segments of `sizes` from `first` on, one after another over a link of
 * `bytesPerSecond`, each segment ready `waitMs` after it is asked for and the next asked for the
 * moment the last arrives.
 */
const starved = (
  sizes: ReadonlyArray<number>,
  bytesPerSecond: number,
  options: {
    readonly first?: number;
    readonly generation?: number;
    readonly start?: number;
    readonly waitMs?: number;
  } = {},
): ReadonlyArray<Timed> => {
  let now = options.start ?? 1_000_000;

  return sizes.map((bytes, offset) => {
    const arrivedAt = now;
    const at = arrivedAt + (options.waitMs ?? 3);

    now = at + (bytes / bytesPerSecond) * 1000;

    return {
      part: Part.Segment({
        generation: options.generation ?? 1,
        index: (options.first ?? 0) + offset,
      }),
      arrivedAt,
      at,
      bytes,
      end: now,
    };
  });
};

/** What the requests of `timeline` show of the link at `now`. */
const estimateAt = (timeline: ReadonlyArray<Timed>, now: number) =>
  estimateOf(seenAt(timeline, now), now);

/** Halfway through the arrival of the last request of `timeline`. */
const midway = (timeline: ReadonlyArray<Timed>): number => {
  const last = timeline.at(-1);

  return last === undefined ? 0 : (last.at + last.end) / 2;
};

/** The requests of `timeline` as seen halfway through its last, and that time. */
const stalledMidway = (timeline: ReadonlyArray<Timed>) => {
  const now = midway(timeline);

  return { requests: seenAt(timeline, now), now };
};

const stalled = (
  demand: number | undefined,
  { requests, now }: { readonly requests: ReadonlyArray<PartRequest>; readonly now: number },
) =>
  Report.Stalled({
    demand: demand === undefined ? undefined : bps(demand),
    fetched: Fetched.Hls({ requests }),
    now,
  });

/**
 * AVPlayer on a Mac playing Sol Levante's 4K copy through a proxy that capped the bytes a second
 * across all its connections, measured on 2026-12-04: its init and segment requests, with when each
 * arrived at the proxy, when its first byte came back, its length, and when the proxy had sent all
 * of it, in milliseconds after the playlist's request. Segment 2 was still arriving when the run
 * ended at 60 s.
 */
const avPlayer = (
  rows: ReadonlyArray<
    readonly [
      index: number | "init",
      arrived: number,
      firstByte: number,
      bytes: number,
      ended: number,
    ]
  >,
): ReadonlyArray<Timed> =>
  rows.map(([index, arrivedAt, at, bytes, end]) => ({
    part: index === "init" ? Part.Init() : Part.Segment({ generation: 1, index }),
    arrivedAt,
    at,
    bytes,
    end,
  }));

/** At 1.4 MB/s, 11.2 Mb/s. */
const avPlayer11 = avPlayer([
  ["init", 178, 182, 3885, 185],
  [0, 258, 261, 11_446_174, 8436],
  [1, 8510, 8513, 13_000_179, 17_798],
  [2, 18_297, 18_301, 100_824_576, 60_199],
]);

/** At 0.6 MB/s, 4.8 Mb/s. */
const avPlayer4 = avPlayer([
  ["init", 206, 210, 3885, 215],
  [0, 280, 282, 11_446_174, 19_358],
  [1, 19_407, 19_411, 13_000_179, 41_076],
  [2, 41_133, 41_136, 100_824_576, 60_193],
]);

describe("demandOf", () => {
  it("asks a copy's or a direct play's average times the peak share", () => {
    const copy = PlaybackPlan.Hls({
      mode: "remux",
      video: VideoPlan.Copy({ dolbyVision: "none" }),
      audio: AudioPlan.Copy({ index: 1 }),
    });

    assert.strictEqual(demandOf(copy, film(18_600_000), 0), 27_900_000);
    assert.strictEqual(
      demandOf(PlaybackPlan.Direct({ audioIndex: 1 }), film(18_600_000), 0),
      27_900_000,
    );
  });

  it("reads the average from the file's size when the probe has none, and knows none without a duration", () => {
    const direct = PlaybackPlan.Direct({ audioIndex: 1 });

    assert.strictEqual(demandOf(direct, film(undefined), 750_000_000), 15_000_000);
    assert.isUndefined(demandOf(direct, film(undefined, 0), 750_000_000));
  });

  it("asks what an encode's playlist promises: its bitrate at its peak, with the audio", () => {
    const media = film(18_600_000);

    const plan = decidePlayback(media, phone, {
      audioIndex: undefined,
      capabilities: verifiedFor(media),
      quality: { maxHeight: 720, maxBitrate: 3_000_000 },
    });

    assert.isTrue(PlaybackPlan.$is("Hls")(plan) && VideoPlan.$is("Encode")(plan.video));

    if (!PlaybackPlan.$is("Hls")(plan) || !VideoPlan.$is("Encode")(plan.video)) return;

    assert.deepStrictEqual(plan.audio, AudioPlan.Aac({ index: 1 }));
    assert.strictEqual(
      demandOf(plan, media, 0),
      plan.video.output.bitrate * 1.5 + audioBitrate(plan.audio, eac3),
    );
  });
});

describe("estimateOf", () => {
  it("measures the link from the time each segment's answer took to bring the next request", () => {
    const timeline = starved([4_000_000, 3_000_000, 5_000_000, 2_000_000], 1_400_000);

    assert.approximately(estimateAt(timeline, midway(timeline)) ?? 0, 1_400_000 * 8, 1);
  });

  it("leaves out the time a segment waited for the encoder", () => {
    const timeline = starved([4_000_000, 3_000_000, 5_000_000], 600_000, { waitMs: 4000 });

    assert.approximately(estimateAt(timeline, midway(timeline)) ?? 0, 600_000 * 8, 1);
  });

  it("rests on one finished segment that carries a megabyte", () => {
    const timeline = starved([4_000_000, 3_000_000], 1_400_000);

    assert.approximately(estimateAt(timeline, midway(timeline)) ?? 0, 1_400_000 * 8, 1);
  });

  it("is at most what the segment still arriving allows", () => {
    const slowed = starved([4_000_000, 4_000_000], 1_400_000);
    const since = (slowed.at(-1)?.at ?? 0) + 10_000;

    // The player had not received the last 4 MB 10 s after its answer began: under 3.2 Mb/s.
    assert.approximately(estimateAt(slowed, since) ?? 0, 3_200_000, 1);
  });

  it("stands on the segment still arriving alone when no megabyte finished", () => {
    const first = starved([11_446_174], 600_000);
    const since = (first[0]?.at ?? 0) + 15_000;

    assert.approximately(estimateAt(first, since) ?? 0, (11_446_174 * 8) / 15, 1);

    const small = starved([300_000, 300_000, 300_000, 300_000], 1_400_000);

    // Halfway through the last 300 kB, the bound is twice the link.
    assert.approximately(estimateAt(small, midway(small)) ?? 0, 2 * 1_400_000 * 8, 1);
  });

  it("knows nothing without a segment that arrived or is arriving", () => {
    const waiting = starved([4_000_000], 1_400_000, { waitMs: 5000 });

    assert.isUndefined(estimateAt(waiting, (waiting[0]?.arrivedAt ?? 0) + 2000));
    assert.isUndefined(estimateOf([], 0));

    assert.isUndefined(
      estimateOf(
        [
          {
            part: Part.Init(),
            arrivedAt: 0,
            answer: PartAnswer.Sent({ at: 5, bytes: 900, writtenAt: 6 }),
          },
        ],
        20_000,
      ),
    );
  });

  it.each([
    ["11.2 Mb/s", avPlayer11, 11_200_000],
    ["4.8 Mb/s", avPlayer4, 4_800_000],
  ] as const)("reads AVPlayer's requests on a %s link within 15%", (_, timeline, link) => {
    for (const seconds of [20, 30, 45]) {
      const estimate = estimateAt(timeline, seconds * 1000) ?? 0;

      assert.approximately(estimate / link, 1, 0.15, `${seconds} s in: ${estimate}`);
    }
  });

  it("knows nothing when a request arrived before the service finished the one before it", () => {
    // Three 2 MB segments asked for 100 ms apart, each answered 10 ms after it arrived, sharing a
    // 2.4 Mb/s link: the service writes them all for about 20 s.
    const parallel = [0, 1, 2].map((index): Timed => ({
      part: Part.Segment({ generation: 1, index }),
      arrivedAt: index * 100,
      at: index * 100 + 10,
      bytes: 2_000_000,
      end: 20_000 + index * 10,
    }));

    for (const now of [3000, 25_000]) assert.isUndefined(estimateAt(parallel, now));

    // The first request still waited for its segment when the second arrived.
    const early: ReadonlyArray<PartRequest> = [
      {
        part: Part.Segment({ generation: 1, index: 0 }),
        arrivedAt: 0,
        answer: PartAnswer.Waiting(),
      },
      {
        part: Part.Segment({ generation: 1, index: 1 }),
        arrivedAt: 5,
        answer: PartAnswer.Sending({ at: 6, bytes: 4_000_000 }),
      },
    ];

    assert.isUndefined(estimateOf(early, 10_000));
  });

  it("reads only the latest run, never one before a seek, a new generation, or a retry", () => {
    const slow = starved([2_000_000, 2_000_000, 2_000_000], 600_000);
    const after = (slow.at(-1)?.end ?? 0) + 20_000;

    const breaks = [
      { first: 7, generation: 1 },
      { first: 3, generation: 2 },
      { first: 2, generation: 1 },
    ];

    for (const { first, generation } of breaks) {
      const fast = starved([4_000_000, 4_000_000, 4_000_000], 5_000_000, {
        first,
        generation,
        start: after,
      });

      const both = [...slow, ...fast];

      assert.approximately(estimateAt(both, midway(both)) ?? 0, 5_000_000 * 8, 1);

      // With only the first segment after the break arriving, its bound alone speaks, never the
      // slower run before the break.
      const one = [...slow, ...fast.slice(0, 1)];
      const since = (fast[0]?.at ?? 0) + 200;

      assert.approximately(estimateAt(one, since) ?? 0, (4_000_000 * 8) / 0.2, 1);
    }
  });

  it.prop(
    "finds the rate of any run a starved player fetched at one speed, else the bound",
    {
      sizes: Schema.Array(
        Schema.Int.check(Schema.isBetween({ minimum: 100_000, maximum: 9e7 })),
      ).check(Schema.isMinLength(2)),
      bytesPerSecond: Schema.Int.check(Schema.isBetween({ minimum: 50_000, maximum: 1e8 })),
      waitMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 20_000 })),
    },
    ({ sizes, bytesPerSecond, waitMs }) => {
      const timeline = starved(sizes, bytesPerSecond, { waitMs });
      const estimate = estimateAt(timeline, midway(timeline)) ?? 0;
      const finished = sizes.slice(0, -1).reduce((total, size) => total + size, 0);

      // Halfway through the last segment the bound is twice the link, so a finished megabyte wins.
      const expected = finished >= ESTIMATE_BYTES ? 1 : 2;

      assert.approximately(estimate / (bytesPerSecond * 8), expected, 1e-5);
    },
  );
});

describe("learn", () => {
  const remux = 27_900_000;

  it("lowers the limit to the stalled stream's demand or its speed, scaled, whichever is lower", () => {
    const fetch = stalledMidway(
      starved([12_000_000, 6_000_000, 5_000_000, 101_000_000], 1_400_000),
    );

    const learned = learn(NOTHING_LEARNED, stalled(remux, fetch));

    assert.strictEqual(learned.limit, Math.round(11_200_000 * SPEED_SHARE));
    assert.approximately(learned.estimate ?? 0, 11_200_000, 1);

    const fast = stalledMidway(starved([12_000_000, 6_000_000, 5_000_000], 12_500_000));

    assert.strictEqual(
      learn(NOTHING_LEARNED, stalled(remux, fast)).limit,
      Math.round(remux * STALL_SHARE),
    );
  });

  it("goes lower again on a second stall, and keeps the last speed when the next shows none", () => {
    const first = learn(
      NOTHING_LEARNED,
      stalled(remux, stalledMidway(starved([12_000_000, 6_000_000, 5_000_000], 1_400_000))),
    );

    const parallel: ReadonlyArray<PartRequest> = [0, 1].map((index) => ({
      part: Part.Segment({ generation: 1, index }),
      arrivedAt: index,
      answer: PartAnswer.Sending({ at: index + 5, bytes: 3_000_000 }),
    }));

    const second = learn(first, stalled(5_000_000, { requests: parallel, now: 9000 }));

    assert.strictEqual(second.limit, Math.round(5_000_000 * STALL_SHARE));
    assert.strictEqual(second.estimate, first.estimate);
  });

  it("never raises the limit when a later stall shows a faster link", () => {
    const slow = learn(
      NOTHING_LEARNED,
      stalled(remux, stalledMidway(starved([4_000_000, 4_000_000], 62_500))),
    );

    assert.strictEqual(slow.limit, Math.round(500_000 * SPEED_SHARE));

    // The lowest rung asks more than the limit; its stall shows a 2 Mb/s link.
    const floor = learn(
      slow,
      stalled(1_692_000, stalledMidway(starved([1_000_000, 1_000_000, 1_000_000], 250_000))),
    );

    assert.strictEqual(floor.limit, slow.limit);
    assert.approximately(floor.estimate ?? 0, 2_000_000, 1);

    const unknown = learn(
      slow,
      stalled(undefined, stalledMidway(starved([4_000_000, 4_000_000], 6_250_000))),
    );

    assert.strictEqual(unknown.limit, slow.limit);
  });

  it("changes nothing when the stream's latest request stood still on the service", () => {
    const ready = starved([4_000_000, 4_000_000, 4_000_000], 1_400_000);
    const last = ready.at(-1)?.end ?? 0;
    const arrivedAt = last + 50;
    const segment = Part.Segment({ generation: 1, index: 3 });

    const latest: ReadonlyArray<readonly [PartAnswer, number]> = [
      [PartAnswer.Waiting(), arrivedAt + ENCODER_WAIT_MS],
      [PartAnswer.Sending({ at: arrivedAt + 20_000, bytes: 4_000_000 }), arrivedAt + 25_000],
      [
        PartAnswer.Sent({ at: arrivedAt + 20_000, bytes: 4_000, writtenAt: arrivedAt + 20_001 }),
        arrivedAt + 25_000,
      ],
      [PartAnswer.Failed({ at: arrivedAt + 30_000 }), arrivedAt + 30_001],
    ];

    for (const [answer, now] of latest) {
      const requests = [...seenAt(ready, last), { part: segment, arrivedAt, answer }];

      assert.deepStrictEqual(
        learn(NOTHING_LEARNED, stalled(remux, { requests, now })),
        NOTHING_LEARNED,
      );
    }
  });

  it("blames the connection for a request that waited a second and then spent long arriving", () => {
    const late = starved([13_000_000], 600_000, { waitMs: 1200 });
    const now = (late[0]?.at ?? 0) + 20_000;
    const learned = learn(NOTHING_LEARNED, stalled(remux, { requests: seenAt(late, now), now }));

    assert.approximately(learned.estimate ?? 0, (13_000_000 * 8) / 20, 1);
    assert.isDefined(learned.limit);
  });

  it("counts a request that waited less than the encoder's share as the connection's", () => {
    const quick = starved([4_000_000], 1_400_000, { waitMs: ENCODER_WAIT_MS - 1 });

    assert.isDefined(learn(NOTHING_LEARNED, stalled(remux, stalledMidway(quick))).limit);
  });

  it("changes nothing for a stream the player never asked a segment of", () => {
    const initOnly: ReadonlyArray<PartRequest> = [
      {
        part: Part.Init(),
        arrivedAt: 0,
        answer: PartAnswer.Sent({ at: 5, bytes: 900, writtenAt: 6 }),
      },
    ];

    for (const requests of [initOnly, []]) {
      assert.deepStrictEqual(
        learn(NOTHING_LEARNED, stalled(remux, { requests, now: 20_000 })),
        NOTHING_LEARNED,
      );
    }
  });

  it("judges a stall in direct play by the file's demand alone", () => {
    const learned = learn(
      { limit: undefined, estimate: bps(8_000_000) },
      Report.Stalled({ demand: bps(remux), fetched: Fetched.Direct(), now: 0 }),
    );

    assert.deepStrictEqual(learned, {
      limit: bps(Math.round(remux * STALL_SHARE)),
      estimate: bps(8_000_000),
    });
  });

  it("learns nothing from a plain report", () => {
    const known: Learned = { limit: bps(10_000_000), estimate: bps(9_000_000) };

    assert.strictEqual(learn(known, Report.Plain()), known);
  });

  it.prop(
    "never raises the limit within a session, whatever later stalls show",
    {
      stalls: Schema.Array(
        Schema.Struct({
          demand: Schema.UndefinedOr(
            Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: 2e8 })),
          ),
          bytesPerSecond: Schema.Int.check(Schema.isBetween({ minimum: 10_000, maximum: 5e7 })),
        }),
      ),
    },
    ({ stalls }) => {
      let learned = NOTHING_LEARNED;

      for (const { demand, bytesPerSecond } of stalls) {
        const before = learned.limit;

        learned = learn(
          learned,
          stalled(
            demand,
            stalledMidway(starved([2_000_000, 2_000_000, 2_000_000], bytesPerSecond)),
          ),
        );

        assert.isDefined(learned.limit);
        assert.isTrue(before === undefined || learned.limit <= before);

        if (demand !== undefined) {
          assert.isAtMost(learned.limit, Math.round(demand * STALL_SHARE));
        }
      }
    },
  );
});

describe("remember", () => {
  const known: Learned = { limit: bps(5_000_000), estimate: bps(8_000_000) };
  const direct = Report.Stalled({ demand: bps(10_000_000), fetched: Fetched.Direct(), now: 0 });

  it("keeps a session's learned connection while it negotiates on Auto within a day", () => {
    const all = new Map<string, Remembered>([["a", { learned: known, at: 0 }]]);
    const [learned, kept] = remember(all, "a", Report.Plain(), LEARNED_FOR_MS - 1);

    assert.strictEqual(learned, known);
    assert.deepStrictEqual([...kept], [["a", { learned: known, at: LEARNED_FOR_MS - 1 }]]);
  });

  it("forgets a session idle for a day before reading it, and others with it", () => {
    const all = new Map<string, Remembered>([
      ["a", { learned: known, at: 0 }],
      ["b", { learned: known, at: 10 }],
    ]);

    const [learned, kept] = remember(all, "a", Report.Plain(), LEARNED_FOR_MS + 10);

    assert.deepStrictEqual(learned, NOTHING_LEARNED);
    assert.strictEqual(kept.size, 0);
  });

  it("keeps nothing for a session that knows nothing", () => {
    const [learned, kept] = remember(new Map<string, Remembered>(), "a", Report.Plain(), 0);

    assert.deepStrictEqual(learned, NOTHING_LEARNED);
    assert.strictEqual(kept.size, 0);
  });

  it("forgets the longest idle sessions past its size", () => {
    const all = new Map<number, Remembered>(
      Array.from({ length: LEARNED_SESSIONS }, (_, id) => [id, { learned: known, at: id }]),
    );

    const [, renewed] = remember(all, 0, Report.Plain(), LEARNED_SESSIONS);
    const [learned, kept] = remember(renewed, LEARNED_SESSIONS, direct, LEARNED_SESSIONS + 1);

    assert.strictEqual(learned.limit, 6_000_000);
    assert.strictEqual(kept.size, LEARNED_SESSIONS);
    assert.isFalse(kept.has(1));
    assert.isTrue(kept.has(0));
    assert.deepStrictEqual([...kept.keys()].slice(-2), [0, LEARNED_SESSIONS]);
  });
});

describe("qualityWithin", () => {
  const aac = { audioBitrate: 192_000, codec: "hevc" } as const;

  it("asks for the tallest rung the encoder may run at three quarters of its table rate", () => {
    const fast = qualityWithin(bps(Math.round(11_200_000 * SPEED_SHARE)), aac);
    const slow = qualityWithin(bps(Math.round(4_800_000 * SPEED_SHARE)), aac);

    // 1080 lines of HEVC take 6 Mb/s by the table; 5.1 Mb/s is more than three quarters of it.
    assert.deepStrictEqual(fast, { maxHeight: 1080, maxBitrate: 5_098_666 });
    assert.deepStrictEqual(slow, { maxHeight: 480, maxBitrate: 2_111_999 });
    assert.strictEqual(qualityWithin(bps(200_000_000), aac).maxHeight, 2160);
  });

  it("picks the height by the codec's share of the table", () => {
    const limit = bps(Math.round(11_200_000 * SPEED_SHARE));

    assert.strictEqual(qualityWithin(limit, aac).maxHeight, 1080);
    assert.strictEqual(qualityWithin(limit, { ...aac, codec: "h264" }).maxHeight, 720);
  });

  it("answers the lowest rung at the least bitrate when nothing fits", () => {
    assert.deepStrictEqual(qualityWithin(bps(500_000), aac), {
      maxHeight: 480,
      maxBitrate: LOWEST_BITRATE,
    });
  });

  it.prop(
    "keeps an encode at its bitrate, with its audio, under the limit, unless the lowest rung",
    {
      limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3e8 })),
      audio: Schema.Literals([0, 192_000, 576_000, 1_536_000, 6_912_000]),
      codec: Schema.Literals(["h264", "hevc", "av1"]),
    },
    ({ limit, audio, codec }) => {
      const quality = qualityWithin(bps(limit), { audioBitrate: audio, codec });
      const maxBitrate = quality.maxBitrate ?? 0;
      const maxHeight = quality.maxHeight ?? 0;

      if (maxBitrate > LOWEST_BITRATE) assert.isBelow(maxBitrate * 1.5 + audio, limit);
      assert.include(RUNG_HEIGHTS, maxHeight);

      if (maxHeight !== RUNG_HEIGHTS.at(-1)) {
        assert.isAtMost(tableBitrate(maxHeight, codec) * RUNG_SHARE, maxBitrate);
      }

      const taller = RUNG_HEIGHTS[RUNG_HEIGHTS.indexOf(maxHeight) - 1];

      if (taller !== undefined) {
        assert.isAbove(tableBitrate(taller, codec) * RUNG_SHARE, maxBitrate);
      }
    },
  );
});

describe("tighter", () => {
  it("keeps the viewer's own cap where it is lower, field by field", () => {
    assert.deepStrictEqual(
      tighter({ maxHeight: 720 }, { maxHeight: 1080, maxBitrate: 6_000_000 }),
      { maxHeight: 720, maxBitrate: 6_000_000 },
    );

    assert.deepStrictEqual(
      tighter({ maxBitrate: 2_000_000 }, { maxHeight: 1080, maxBitrate: 6_000_000 }),
      { maxHeight: 1080, maxBitrate: 2_000_000 },
    );

    assert.deepStrictEqual(tighter(undefined, { maxHeight: 480, maxBitrate: 1_000_000 }), {
      maxHeight: 480,
      maxBitrate: 1_000_000,
    });
  });
});
