import { assert, describe, it } from "@effect/vitest";
import type { ClientCapabilities } from "@lar-media/contracts/media-playback";
import { BitsPerSecond } from "@lar-media/contracts/units";
import { Schema } from "effect";

import type { AudioTrack, MediaProbe, VideoStream } from "../media/media-probe.ts";
import { verifiedFor } from "../testing/capability-snapshots.ts";
import {
  demandOf,
  ENCODER_WAIT_MS,
  estimateOf,
  Fetched,
  type Learned,
  learn,
  limitOf,
  LOWEST_BITRATE,
  NOTHING_LEARNED,
  Part,
  PartAnswer,
  type PartRequest,
  qualityWithin,
  Report,
  RUNG_HEIGHTS,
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

/** A request for segment `index` that arrived at `arrivedAt` and began to go out at `at`. */
const sent = (index: number, arrivedAt: number, at: number, bytes: number): PartRequest => ({
  part: Part.Segment({ index }),
  arrivedAt,
  answer: PartAnswer.Sent({ at, bytes }),
});

/**
 * The requests a starved player makes fetching segments of `sizes` from `first` on, one after
 * another over a link of `bytesPerSecond`, each segment ready `waitMs` after it is asked for.
 */
const fetched = (
  sizes: ReadonlyArray<number>,
  bytesPerSecond: number,
  options: { readonly first?: number; readonly start?: number; readonly waitMs?: number } = {},
): ReadonlyArray<PartRequest> => {
  let now = options.start ?? 1_000_000;

  return sizes.map((bytes, offset) => {
    const arrivedAt = now;
    const at = arrivedAt + (options.waitMs ?? 3);

    now = at + (bytes / bytesPerSecond) * 1000;

    return sent((options.first ?? 0) + offset, arrivedAt, at, bytes);
  });
};

const stalled = (
  demand: number | undefined,
  requests: ReadonlyArray<PartRequest>,
  now = (requests.at(-1)?.arrivedAt ?? 0) + 20_000,
) =>
  Report.Stalled({
    demand: demand === undefined ? undefined : bps(demand),
    fetched: Fetched.Hls({ requests }),
    now,
  });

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
    const estimate = estimateOf(fetched([4_000_000, 3_000_000, 5_000_000, 2_000_000], 1_400_000));

    assert.isDefined(estimate);
    assert.approximately(estimate, 1_400_000 * 8, 1);
  });

  it("leaves out the time a segment waited for the encoder", () => {
    const estimate = estimateOf(
      fetched([4_000_000, 3_000_000, 5_000_000], 600_000, { waitMs: 4000 }),
    );

    assert.approximately(estimate ?? 0, 600_000 * 8, 1);
  });

  it("needs two gaps and a megabyte, and knows nothing from less", () => {
    assert.isUndefined(estimateOf(fetched([4_000_000, 3_000_000], 1_400_000)));
    assert.isUndefined(estimateOf(fetched([300_000, 300_000, 300_000, 300_000], 1_400_000)));
    assert.isUndefined(estimateOf([]));
  });

  it("reads only the last run of consecutive segments, after a seek or a retried request", () => {
    const fast = fetched([4_000_000, 4_000_000, 4_000_000], 5_000_000);
    const after = (fast.at(-1)?.arrivedAt ?? 0) + 20_000;

    for (const first of [7, 2]) {
      const slow = fetched([2_000_000, 2_000_000, 2_000_000], 600_000, { first, start: after });

      assert.approximately(estimateOf([...fast, ...slow]) ?? 0, 600_000 * 8, 1);
    }
  });

  it("counts no pair whose next request arrived before the earlier one's answer", () => {
    const overlapping = [
      sent(0, 0, 10, 4_000_000),
      sent(1, 5, 4000, 4_000_000),
      sent(2, 3000, 8000, 4_000_000),
    ];

    assert.isUndefined(estimateOf(overlapping));
  });

  it.prop(
    "finds the rate of any run a starved player fetched at one speed",
    {
      sizes: Schema.Array(
        Schema.Int.check(Schema.isBetween({ minimum: 400_000, maximum: 9e7 })),
      ).check(Schema.isMinLength(3)),
      bytesPerSecond: Schema.Int.check(Schema.isBetween({ minimum: 50_000, maximum: 1e8 })),
      waitMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 20_000 })),
    },
    ({ sizes, bytesPerSecond, waitMs }) => {
      const estimate = estimateOf(fetched(sizes, bytesPerSecond, { waitMs }));
      const counted = sizes.slice(0, -1).reduce((total, size) => total + size, 0);

      if (counted < 1_000_000) {
        assert.isUndefined(estimate);
      } else {
        assert.approximately((estimate ?? 0) / (bytesPerSecond * 8), 1, 1e-5);
      }
    },
  );
});

describe("learn", () => {
  const remux = 27_900_000;

  it("lowers the ceiling to the stalled stream's demand, scaled, and keeps the estimate", () => {
    const learned = learn(
      NOTHING_LEARNED,
      stalled(remux, fetched([12_000_000, 6_000_000, 5_000_000, 101_000_000], 1_400_000)),
    );

    assert.strictEqual(learned.ceiling, Math.round(remux * STALL_SHARE));
    assert.approximately(learned.estimate ?? 0, 11_200_000, 1);
    assert.strictEqual(limitOf(learned), Math.round(11_200_000 * SPEED_SHARE));
  });

  it("goes lower again on a second stall, and keeps the last estimate when the next gives none", () => {
    const first = learn(
      NOTHING_LEARNED,
      stalled(remux, fetched([12_000_000, 6_000_000, 5_000_000], 1_400_000)),
    );

    const second = learn(first, stalled(9_000_000, fetched([3_000_000], 600_000)));

    assert.strictEqual(second.ceiling, Math.round(9_000_000 * STALL_SHARE));
    assert.strictEqual(second.estimate, first.estimate);
    assert.isBelow(limitOf(second) ?? Infinity, limitOf(first) ?? 0);
  });

  it("changes nothing when the stream's latest request waited on the encoder", () => {
    const ready = fetched([4_000_000, 4_000_000, 4_000_000], 1_400_000);
    const last = ready.at(-1)?.arrivedAt ?? 0;

    const waiting: PartRequest = {
      part: Part.Segment({ index: 3 }),
      arrivedAt: last + 3000,
      answer: PartAnswer.Waiting(),
    };

    const late = sent(3, last + 3000, last + 3000 + ENCODER_WAIT_MS, 4_000_000);

    const gaveUp: PartRequest = {
      part: Part.Segment({ index: 3 }),
      arrivedAt: last + 3000,
      answer: PartAnswer.Failed({ at: last + 33_000 }),
    };

    for (const latest of [waiting, late, gaveUp]) {
      assert.deepStrictEqual(
        learn(NOTHING_LEARNED, stalled(remux, [...ready, latest], last + 3000 + ENCODER_WAIT_MS)),
        NOTHING_LEARNED,
      );
    }
  });

  it("counts a request that waited less than the encoder's share as the connection's", () => {
    const quick = fetched([4_000_000], 1_400_000, { waitMs: ENCODER_WAIT_MS - 1 });

    assert.isDefined(learn(NOTHING_LEARNED, stalled(remux, quick)).ceiling);
  });

  it("changes nothing for a stream the player never asked a segment of", () => {
    const initOnly: ReadonlyArray<PartRequest> = [
      { part: Part.Init(), arrivedAt: 0, answer: PartAnswer.Sent({ at: 5, bytes: 900 }) },
    ];

    assert.deepStrictEqual(learn(NOTHING_LEARNED, stalled(remux, initOnly)), NOTHING_LEARNED);
    assert.deepStrictEqual(learn(NOTHING_LEARNED, stalled(remux, [])), NOTHING_LEARNED);
  });

  it("judges a stall in direct play by the file's demand alone", () => {
    const learned = learn(
      { ceiling: undefined, estimate: bps(8_000_000) },
      Report.Stalled({ demand: bps(remux), fetched: Fetched.Direct(), now: 0 }),
    );

    assert.deepStrictEqual(learned, {
      ceiling: bps(Math.round(remux * STALL_SHARE)),
      estimate: bps(8_000_000),
    });
  });

  it("learns nothing from a plain report", () => {
    const known: Learned = { ceiling: bps(10_000_000), estimate: bps(9_000_000) };

    assert.strictEqual(learn(known, Report.Plain()), known);
    assert.isUndefined(limitOf(NOTHING_LEARNED));
  });

  it.prop(
    "never raises the limit within a session",
    {
      ceiling: Schema.UndefinedOr(
        Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: 2e8 })),
      ),
      estimate: Schema.UndefinedOr(
        Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: 2e8 })),
      ),
      demands: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: 2e8 }))),
      bytesPerSecond: Schema.Int.check(Schema.isBetween({ minimum: 10_000, maximum: 5e7 })),
    },
    ({ ceiling, estimate, demands, bytesPerSecond }) => {
      let learned: Learned = {
        ceiling: ceiling === undefined ? undefined : bps(ceiling),
        estimate: estimate === undefined ? undefined : bps(estimate),
      };

      for (const demand of demands) {
        const before = limitOf(learned);
        // A stream answered under the limit stood still: its demand is at most the limit.
        const answered = before === undefined ? demand : Math.min(demand, before);

        learned = learn(
          learned,
          stalled(answered, fetched([2_000_000, 2_000_000, 2_000_000], bytesPerSecond)),
        );

        const after = limitOf(learned);

        assert.isDefined(after);
        assert.isTrue(before === undefined || after < before);
      }
    },
  );
});

describe("qualityWithin", () => {
  const aac = { audioBitrate: 192_000, codec: "hevc" } as const;

  it("asks for the tallest rung whose encode fits, at the bitrate the limit leaves", () => {
    const fast = qualityWithin(bps(Math.round(11_200_000 * SPEED_SHARE)), aac);
    const slow = qualityWithin(bps(Math.round(4_800_000 * SPEED_SHARE)), aac);

    assert.deepStrictEqual(fast, { maxHeight: 720, maxBitrate: 5_098_666 });
    assert.deepStrictEqual(slow, { maxHeight: 480, maxBitrate: 2_111_999 });
    assert.strictEqual(qualityWithin(bps(200_000_000), aac).maxHeight, 2160);
  });

  it("picks the height by the codec's share of the table", () => {
    const limit = bps(10_000_000);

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
        assert.isAtMost(tableBitrate(maxHeight, codec), maxBitrate);
      }

      const taller = RUNG_HEIGHTS[RUNG_HEIGHTS.indexOf(maxHeight) - 1];

      if (taller !== undefined) assert.isAbove(tableBitrate(taller, codec), maxBitrate);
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
