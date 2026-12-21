import { NegotiateResponse } from "@lar-media/contracts/media-playback";
import { Schema } from "effect";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { MAX_RECOVERIES } from "./playback";
import {
  AUTO_LOADING_STALL_AFTER_MS,
  AUTO_STALL_AFTER_MS,
  AUTO_STALL_WINDOW_MS,
  NEGOTIATION_PATIENCE_MS,
  STALL_CHECK_MS,
  StallVerdict,
  answered,
  checked,
  watching,
} from "./stall-watchdog";
import type { StallCheck, StallWatch } from "./stall-watchdog";

const SECOND = 1_000;

type Seen = Omit<StallCheck, "atMs">;

const run = (start: StallWatch, from: number, seconds: number, see: (atMs: number) => Seen) => {
  let watch = start;
  const verdicts: Array<StallVerdict> = [];

  for (let second = 1; second <= seconds; second += 1) {
    const atMs = from + second * SECOND;
    const [next, verdict] = checked(watch, { atMs, ...see(atMs) });

    watch = next;
    verdicts.push(verdict);
  }

  return { watch, verdicts };
};

const recoveries = (verdicts: ReadonlyArray<StallVerdict>): Array<number> =>
  verdicts.flatMap((verdict) => (StallVerdict.$is("Recover")(verdict) ? [verdict.attempt] : []));

/** Each verdict that is not Wait, with the second it came at. */
const acted = (verdicts: ReadonlyArray<StallVerdict>) =>
  verdicts.flatMap((verdict, index) =>
    StallVerdict.$is("Wait")(verdict) ? [] : [[verdict, index + 1] as const],
  );

const STUCK_AT = 2_170_000;

const stuck =
  (auto: boolean, loading = false) =>
  (): Seen => ({
    positionMs: STUCK_AT,
    intended: true,
    loading,
    auto,
    service: "answering",
    negotiatingSinceMs: null,
  });

const decodeStream = Schema.decodeUnknownSync(NegotiateResponse);

/** An answer on Auto with a `height`-line picture, planned within `limit` when one is given. */
const answer = (height: number, limit?: number) =>
  decodeStream({
    mode: "transcode-qsv",
    url: "http://127.0.0.1:9/media/hls/s/1/index.m3u8",
    streamId: "s".padEnd(22, "0"),
    generation: 1,
    startSeconds: 0,
    durationSeconds: 1500,
    video: { codec: "hevc", width: Math.round((height * 16) / 9), height, dynamicRange: "sdr" },
    subtitles: [],
    expiresAt: 4_102_444_800_000,
    connection: limit === undefined ? {} : { limit },
  });

/** Standing still off Auto, while another quality asked for at 5 s has not answered. */
const pending =
  (loading: boolean) =>
  (atMs: number): Seen => ({
    ...stuck(false, loading)(),
    negotiatingSinceMs: atMs >= 5 * SECOND ? 5 * SECOND : null,
  });

describe("checked off Auto", () => {
  it("waits while the viewer paused, however long", () => {
    const { verdicts } = run(watching(STUCK_AT, 0), 0, 3_600, () => ({
      positionMs: STUCK_AT,
      intended: false,
      loading: false,
      auto: true,
      service: "answering",
      negotiatingSinceMs: null,
    }));

    expect(verdicts.every(StallVerdict.$is("Wait"))).toBe(true);
  });

  it("recovers a stalled stream, waiting twice as long each time, then gives up", () => {
    const { verdicts } = run(watching(STUCK_AT, 0), 0, 230, stuck(false));

    expect(acted(verdicts).slice(0, MAX_RECOVERIES + 1)).toStrictEqual([
      [StallVerdict.Recover({ attempt: 1 }), 15],
      [StallVerdict.Recover({ attempt: 2 }), 15 + 30],
      [StallVerdict.Recover({ attempt: 3 }), 15 + 30 + 60],
      [StallVerdict.GiveUp(), 15 + 30 + 60 + 120],
    ]);
  });

  it("starts counting again once a recovered stream plays on", () => {
    const stalled = run(watching(STUCK_AT, 0), 0, 15, stuck(false));

    expect(stalled.watch.attempts).toBe(1);

    const played = run(stalled.watch, 15 * SECOND, 30, (atMs) => ({
      positionMs: STUCK_AT + atMs - 15 * SECOND,
      intended: true,
      loading: false,
      auto: false,
      service: "answering",
      negotiatingSinceMs: null,
    }));

    expect(played.watch.attempts).toBe(0);

    const again = run(played.watch, 45 * SECOND, 15, () => ({
      positionMs: STUCK_AT + 30 * SECOND,
      intended: true,
      loading: false,
      auto: false,
      service: "answering",
      negotiatingSinceMs: null,
    }));

    expect(recoveries(again.verdicts)).toStrictEqual([1]);
  });

  it("keeps counting when a recovered stream stalls again before playing on", () => {
    const first = run(watching(STUCK_AT, 0), 0, 15, stuck(false));

    const second = run(first.watch, 15 * SECOND, 40, (atMs) => ({
      positionMs: STUCK_AT + Math.min(atMs - 15 * SECOND, 2 * SECOND),
      intended: true,
      loading: false,
      auto: false,
      service: "answering",
      negotiatingSinceMs: null,
    }));

    expect(recoveries(second.verdicts)).toStrictEqual([2]);
  });

  it("recovers at the same times while a negotiation is in flight, which holds it off on Auto only", () => {
    expect(acted(run(watching(STUCK_AT, 0), 0, 50, pending(false)).verdicts)).toStrictEqual([
      [StallVerdict.Recover({ attempt: 1 }), 15],
      [StallVerdict.Recover({ attempt: 2 }), 15 + 30],
    ]);
    expect(acted(run(watching(STUCK_AT, 0), 0, 50, pending(true)).verdicts)).toStrictEqual([
      [StallVerdict.Recover({ attempt: 1 }), 30],
    ]);
  });
});

/** Standing still on Auto while a negotiation for a new stream, asked at 0, is in flight. */
const negotiating = (): Seen => ({ ...stuck(true)(), negotiatingSinceMs: 0 });

/** Standing still on Auto where a slow server and a slow link look alike. */
const unknown = (loading: boolean) => (): Seen => ({
  ...stuck(true, loading)(),
  service: "unknown",
});

/** Loading for ten seconds, a six-second stall, twelve seconds of playback, another six. */
const loadedThenStalled = (second: number): number => {
  if (second <= 16) return 0;

  if (second <= 28) return (second - 16) * SECOND;

  return 12 * SECOND;
};

describe("checked on Auto", () => {
  it("keeps the Auto limit while each stalled renegotiation lowers the stream, and gives up after as many recoveries", () => {
    const ladder = [
      answer(2160),
      answer(1080, 7_800_000),
      answer(720, 4_000_000),
      answer(480, 1_600_000),
    ] as const;

    const first = run(watching(STUCK_AT, 0), 0, 8, stuck(true));
    const second = run(answered(first.watch, ladder[0], ladder[1]), 8 * SECOND, 8, stuck(true));
    const third = run(answered(second.watch, ladder[1], ladder[2]), 16 * SECOND, 8, stuck(true));
    const fourth = run(answered(third.watch, ladder[2], ladder[3]), 24 * SECOND, 8, stuck(true));

    expect([first, second, third, fourth].map(({ verdicts }) => verdicts.at(-1))).toStrictEqual([
      StallVerdict.Recover({ attempt: 1 }),
      StallVerdict.Recover({ attempt: 2 }),
      StallVerdict.Recover({ attempt: 3 }),
      StallVerdict.GiveUp(),
    ]);
    expect(
      [first, second, third].every(({ verdicts }) =>
        verdicts.slice(0, -1).every(StallVerdict.$is("Wait")),
      ),
    ).toBe(true);
  });

  it("waits the longer limit after a stalled renegotiation that came back with the same stream, and counts it", () => {
    const first = run(watching(STUCK_AT, 0), 0, 8, stuck(true));

    expect(recoveries(first.verdicts)).toStrictEqual([1]);

    const same = answered(first.watch, answer(2160), answer(2160));
    const second = run(same, 8 * SECOND, 230, stuck(true));

    expect(acted(second.verdicts).slice(0, 3)).toStrictEqual([
      [StallVerdict.Recover({ attempt: 2 }), 30],
      [StallVerdict.Recover({ attempt: 3 }), 30 + 60],
      [StallVerdict.GiveUp(), 30 + 60 + 120],
    ]);
  });

  it("waits the longer limit when a stall at the lowest quality brings back the same stream and limit", () => {
    const first = run(watching(STUCK_AT, 0), 0, 8, stuck(true));
    const same = answered(first.watch, answer(480, 1_600_000), answer(480, 1_600_000));

    expect(same.sameAgain).toBe(true);
    expect(answered(first.watch, answer(480, 1_600_000), answer(480, 1_200_000)).sameAgain).toBe(
      false,
    );
    expect(answered(first.watch, answer(1080, 7_800_000), answer(720, 7_800_000)).sameAgain).toBe(
      false,
    );
  });

  it("recovers playback that stutters once its stand-stills add up within the window", () => {
    // Four seconds still, a second of playback, then still again: eight still seconds by the ninth.
    const positions = [0, 0, 0, 0, 1_000, 1_000, 1_000, 1_000, 1_000];

    const { verdicts } = run(watching(STUCK_AT, 0), 0, positions.length, (atMs) => ({
      positionMs: STUCK_AT + (positions[atMs / SECOND - 1] ?? 0),
      intended: true,
      loading: false,
      auto: true,
      service: "answering",
      negotiatingSinceMs: null,
    }));

    expect(acted(verdicts)).toStrictEqual([[StallVerdict.Recover({ attempt: 1 }), 9]]);
  });

  it("forgets stand-stills older than the window, and the time a stream loaded", () => {
    const { verdicts } = run(watching(STUCK_AT, 0), 0, 34, (atMs) => ({
      positionMs: STUCK_AT + loadedThenStalled(atMs / SECOND),
      intended: true,
      loading: atMs <= 10 * SECOND,
      auto: true,
      service: "answering",
      negotiatingSinceMs: null,
    }));

    expect(verdicts.every(StallVerdict.$is("Wait"))).toBe(true);
  });

  it("never recovers playback whose stand-stills of up to 3 s each come at least 5 s apart", () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.integer({ min: 1, max: 3 }), fc.integer({ min: 5, max: 20 })), {
          minLength: 1,
          maxLength: 12,
        }),
        (spans) => {
          const playhead = spans.flatMap(([still, playing]) => [
            ...Array.from({ length: still }, () => 0),
            ...Array.from({ length: playing }, () => SECOND),
          ]);

          let position = STUCK_AT;

          const { verdicts } = run(watching(STUCK_AT, 0), 0, playhead.length, (atMs) => {
            position += playhead[atMs / SECOND - 1] ?? 0;

            return {
              positionMs: position,
              intended: true,
              loading: false,
              auto: true,
              service: "answering",
              negotiatingSinceMs: null,
            };
          });

          return verdicts.every(StallVerdict.$is("Wait"));
        },
      ),
    );
  });

  it("counts no time the player waits for the media service to answer, and recovers once it does not", () => {
    // Half a minute waiting on the service's encoder, then the link brings nothing for 8 s.
    const { verdicts } = run(watching(STUCK_AT, 0), 0, 38, (atMs) => ({
      positionMs: STUCK_AT,
      intended: true,
      loading: false,
      auto: true,
      service: atMs <= 30 * SECOND ? "waiting" : "answering",
      negotiatingSinceMs: null,
    }));

    expect(acted(verdicts)).toStrictEqual([[StallVerdict.Recover({ attempt: 1 }), 38]]);
  });

  it("holds off while a negotiation is in flight, and counts one that never answers", () => {
    const { verdicts } = run(watching(STUCK_AT, 0), 0, 50, negotiating);

    expect(acted(verdicts)[0]).toStrictEqual([
      StallVerdict.Recover({ attempt: 1 }),
      NEGOTIATION_PATIENCE_MS / SECOND + AUTO_STALL_AFTER_MS / SECOND,
    ]);
  });

  it("gives each negotiation its own hold, from when it began", () => {
    // One negotiation from 0 s, answered at 29.5 s by asking again at once: no check sees a gap.
    const { verdicts } = run(watching(STUCK_AT, 0), 0, 70, (atMs) => ({
      ...stuck(true)(),
      negotiatingSinceMs: atMs < 29_500 ? 0 : 29_500,
    }));

    // The Auto limit, counted from the last check the second negotiation held off.
    expect(acted(verdicts)[0]).toStrictEqual([
      StallVerdict.Recover({ attempt: 1 }),
      Math.floor((29_500 + NEGOTIATION_PATIENCE_MS) / SECOND) + AUTO_STALL_AFTER_MS / SECOND,
    ]);
  });

  it("counts no time between checks far apart, as after a suspended app or page", () => {
    // The clock jumps a minute with the playhead where it was, then the link brings nothing.
    for (const loading of [false, true]) {
      const [resumed, verdict] = checked(watching(STUCK_AT, 0), {
        atMs: 60 * SECOND,
        ...stuck(true, loading)(),
      });

      expect(verdict).toStrictEqual(StallVerdict.Wait());

      const after = run(resumed, 60 * SECOND, 20, stuck(true, loading));

      expect(acted(after.verdicts)[0]).toStrictEqual([
        StallVerdict.Recover({ attempt: 1 }),
        (loading ? AUTO_LOADING_STALL_AFTER_MS : AUTO_STALL_AFTER_MS) / SECOND,
      ]);
    }

    expect(STALL_CHECK_MS).toBe(SECOND);
  });

  it("starts the count over at a late check that finds the playhead moved, or the service late", () => {
    const eleven = run(watching(STUCK_AT, 0), 0, 11, stuck(true, true));

    // 11 s loading, then a check 5 s late: the playhead moved meanwhile, or the service is late.
    for (const late of [
      { ...stuck(true, true)(), positionMs: STUCK_AT + 300 },
      { ...stuck(true, true)(), service: "waiting" as const },
    ]) {
      const [resumed, verdict] = checked(eleven.watch, { atMs: 16 * SECOND, ...late });

      expect(verdict).toStrictEqual(StallVerdict.Wait());

      const after = run(resumed, 16 * SECOND, 20, () => ({
        ...stuck(true, true)(),
        positionMs: late.positionMs,
      }));

      expect(acted(after.verdicts)[0]).toStrictEqual([
        StallVerdict.Recover({ attempt: 1 }),
        AUTO_LOADING_STALL_AFTER_MS / SECOND,
      ]);
    }
  });

  it("recovers a real stall whose checks keep coming late, delayed by the gaps and no more", () => {
    // Seven checks a second apart, then one 5 s late, over and over, as on a busy main thread.
    for (const [loading, recoversAtMs] of [
      [false, 13 * SECOND],
      [true, 17 * SECOND],
    ] as const) {
      let watch = watching(STUCK_AT, 0);
      let atMs = 0;
      let recoveredAtMs: number | null = null;

      for (let check = 1; check <= 60 && recoveredAtMs === null; check += 1) {
        atMs += check % 8 === 0 ? 5 * SECOND : SECOND;

        const [next, verdict] = checked(watch, { atMs, ...stuck(true, loading)() });

        watch = next;

        if (StallVerdict.$is("Recover")(verdict)) recoveredAtMs = atMs;
      }

      expect(recoveredAtMs).toBe(recoversAtMs);
    }
  });

  it("waits as long as off Auto when a slow server and a slow link look alike", () => {
    expect(acted(run(watching(STUCK_AT, 0), 0, 40, unknown(true)).verdicts)[0]).toStrictEqual([
      StallVerdict.Recover({ attempt: 1 }),
      30,
    ]);
    expect(acted(run(watching(STUCK_AT, 0), 0, 20, unknown(false)).verdicts)[0]).toStrictEqual([
      StallVerdict.Recover({ attempt: 1 }),
      15,
    ]);
  });

  it("off Auto, lets playback that stutters go on, as it waits for one long stand-still", () => {
    // Four seconds still, a second of playback, for a minute.
    const { verdicts } = run(watching(STUCK_AT, 0), 0, 60, (atMs) => ({
      positionMs: STUCK_AT + Math.floor(atMs / SECOND / 5) * SECOND,
      intended: true,
      loading: false,
      auto: false,
      service: "answering",
      negotiatingSinceMs: null,
    }));

    expect(verdicts.every(StallVerdict.$is("Wait"))).toBe(true);
    expect(AUTO_STALL_WINDOW_MS).toBeGreaterThan(AUTO_STALL_AFTER_MS);
  });

  it("returns to the Auto limit once playback plays on after a stream came back the same", () => {
    const first = run(watching(STUCK_AT, 0), 0, 8, stuck(true));
    const same = answered(first.watch, answer(2160), answer(2160));

    const played = run(same, 8 * SECOND, 20, (atMs) => ({
      positionMs: STUCK_AT + atMs - 8 * SECOND,
      intended: true,
      loading: false,
      auto: true,
      service: "answering",
      negotiatingSinceMs: null,
    }));

    expect(played.watch).toMatchObject({ attempts: 0, sameAgain: false });

    const again = run(played.watch, 28 * SECOND, 20, () => ({
      positionMs: STUCK_AT + 20 * SECOND,
      intended: true,
      loading: false,
      auto: true,
      service: "answering",
      negotiatingSinceMs: null,
    }));

    expect(acted(again.verdicts)[0]).toStrictEqual([StallVerdict.Recover({ attempt: 1 }), 8]);
  });
});

const start = (seconds: number, see: (atMs: number) => Seen) =>
  run(watching(STUCK_AT, 0), 0, seconds, see);

describe("startup buffer and byte progress on Auto", () => {
  const loading = stuck(true, true)();
  const idle = { ...loading, startup: { bufferedAheadMs: 0, bytesLoaded: 0 } };

  it.each(["answering", "unknown"] as const)(
    "waits for growing buffer when the service is %s",
    (service) => {
      const { watch, verdicts } = start(45, (atMs) => ({
        ...loading,
        service,
        startup: { bufferedAheadMs: Math.floor(atMs / (2 * SECOND)) * 300, bytesLoaded: null },
      }));

      expect(acted(verdicts)).toStrictEqual([]);
      expect(watch.slowStartup).toBe(false);
    },
  );

  it("waits while bytes arrive before playable buffer", () => {
    const { watch, verdicts } = start(35, (atMs) => ({
      ...loading,
      startup: { bufferedAheadMs: 0, bytesLoaded: (atMs / SECOND) * 16_384 },
    }));

    expect(acted(verdicts)).toStrictEqual([]);
    expect(watch.slowStartup).toBe(false);
  });

  it("marks five idle seconds as slow and restarts the clock after waiting on the encoder", () => {
    const before = start(5, () => idle);
    expect(before.watch.slowStartup).toBe(false);
    const [slow, verdict] = checked(before.watch, { ...idle, atMs: 6 * SECOND });
    expect(verdict).toStrictEqual(StallVerdict.Wait());
    expect(slow.slowStartup).toBe(true);
    const waited = run(slow, 6 * SECOND, 10, () => ({ ...idle, service: "waiting" }));
    expect(waited.watch.slowStartup).toBe(false);
    expect(acted(waited.verdicts)).toStrictEqual([]);
    const resumed = run(waited.watch, 16 * SECOND, 4, () => idle);
    expect(resumed.watch.slowStartup).toBe(false);
    expect(acted(resumed.verdicts)).toStrictEqual([]);
    expect(checked(resumed.watch, { ...idle, atMs: 21 * SECOND })[0].slowStartup).toBe(true);
  });

  it("recovers five seconds after the last fragment bytes arrive without playable buffer", () => {
    const { watch, verdicts } = start(8, (atMs) => ({
      ...loading,
      startup: { bufferedAheadMs: 0, bytesLoaded: atMs >= 2 * SECOND ? 32_768 : 0 },
    }));

    expect(acted(verdicts)).toStrictEqual([[StallVerdict.Recover({ attempt: 1 }), 7]]);
    expect(watch.slowStartup).toBe(false);
  });

  it("marks native HLS as slow without restarting and clears the warning on buffer growth", () => {
    const native = {
      ...loading,
      service: "unknown",
      startup: { bufferedAheadMs: 0, bytesLoaded: 65_536 },
    } as const;

    const { watch, verdicts } = start(10, () => native);
    expect(acted(verdicts)).toStrictEqual([]);
    expect(watch.slowStartup).toBe(true);

    const [grew, verdict] = checked(watch, {
      ...native,
      atMs: 11 * SECOND,
      startup: { ...native.startup, bufferedAheadMs: 400 },
    });

    expect(verdict).toStrictEqual(StallVerdict.Wait());
    expect(grew.slowStartup).toBe(false);
  });

  it("resets startup tracking on pause, playback, a new answer or recovery", () => {
    const native = {
      ...loading,
      service: "unknown",
      startup: { bufferedAheadMs: 0, bytesLoaded: null },
    } as const;

    const slow = start(6, () => native).watch;
    expect(slow.slowStartup).toBe(true);
    expect(slow.startupProgress).not.toBeNull();

    const recovered = start(6, () => ({
      ...loading,
      startup: { bufferedAheadMs: 0, bytesLoaded: 10_000 },
    }));

    expect(acted(recovered.verdicts)).toStrictEqual([[StallVerdict.Recover({ attempt: 1 }), 6]]);

    for (const watch of [
      checked(slow, { ...native, atMs: 7 * SECOND, intended: false })[0],
      checked(slow, { ...native, atMs: 7 * SECOND, loading: false })[0],
      answered(slow, answer(1080), answer(720, 4_000_000)),
      recovered.watch,
    ]) {
      expect(watch.slowStartup).toBe(false);
      expect(watch.startupProgress).toBeNull();
    }
  });
});
