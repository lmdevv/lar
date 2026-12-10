import { Brand } from "effect";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PlatformSdk } from "./platform/promise";
import { PROGRESS_INTERVAL_MS } from "./playback";
import { meterViewing, meterWatching, reportProgress } from "./progress-report";
import type { ReportedStart } from "./progress-report";
import type { PlayerEvent, PlayerPort } from "./room-sync/player-port";

type ReportCall = PlatformSdk["movies"]["play"]["report"];

type Report = Parameters<ReportCall>[0];

type Receipt = Awaited<ReturnType<ReportCall>>;

/**
 * A monotonic clock on the fake timers that stops while the device sleeps, as `performance.now()`
 * does on macOS and iOS.
 */
class SleepingClock {
  #slept = 0;
  #asleepAt: number | null = null;

  readonly now = (): number => this.#asleepAt ?? Date.now() - this.#slept;

  /** Sleeps `ms`: wall time and the timers move on, this clock does not. */
  sleep(ms: number): void {
    this.#asleepAt = this.now();
    vi.advanceTimersByTime(ms);
    this.#asleepAt = null;
    this.#slept += ms;
  }
}

/**
 * A player whose picture moves on `clock` while it plays, at its rate. `frozen` holds the picture
 * still while it claims to play, as a stall nobody reported. `stepMs` reports the position in
 * steps, as a cast receiver does.
 */
class FakePlayer implements PlayerPort {
  paused = true;
  buffering = false;
  frozen = false;
  rate = 1;
  stepMs = 0;
  #positionMs = 0;
  #since: number;
  readonly #clock: SleepingClock;
  readonly #listeners = new Set<(event: PlayerEvent) => void>();

  constructor(clock: SleepingClock) {
    this.#clock = clock;
    this.#since = clock.now();
  }

  #exactMs(): number {
    const moving = !this.paused && !this.buffering && !this.frozen;

    return this.#positionMs + (moving ? (this.#clock.now() - this.#since) * this.rate : 0);
  }

  /** Changes how the picture moves from now on, with the position it reached kept. */
  set(change: Partial<Pick<FakePlayer, "paused" | "buffering" | "frozen" | "rate">>): void {
    this.#positionMs = this.#exactMs();
    this.#since = this.#clock.now();
    Object.assign(this, change);
  }

  positionMs = (): number => {
    const exact = this.#exactMs();

    return this.stepMs > 0 ? Math.floor(exact / this.stepMs) * this.stepMs : exact;
  };
  isPaused = (): boolean => this.paused;
  isBuffering = (): boolean => this.buffering;
  playbackRate = (): number => this.rate;
  setPlaybackRate = (rate: number): void => {
    this.set({ rate });
  };
  seek = (positionMs: number): void => {
    this.set({});
    this.#positionMs = positionMs;
    this.emit("seeked");
  };
  play = (): Promise<void> => {
    this.set({ paused: false });
    this.emit("playing");

    return Promise.resolve();
  };
  pause = (): void => {
    this.set({ paused: true });
    this.emit("paused");
  };
  subscribe = (listener: (event: PlayerEvent) => void): (() => void) => {
    this.#listeners.add(listener);

    return () => {
      this.#listeners.delete(listener);
    };
  };

  stall(): void {
    this.set({ buffering: true });
    this.emit("waiting");
  }

  unstall(): void {
    this.set({ buffering: false });
    this.emit("playing");
  }

  emit(event: PlayerEvent): void {
    for (const listener of this.#listeners) listener(event);
  }
}

const playerOn = () => {
  const clock = new SleepingClock();

  return { clock, player: new FakePlayer(clock) };
};

describe("meterWatching", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("counts only while the picture plays: a pause and a stall add nothing", () => {
    const { clock, player } = playerOn();
    const meter = meterWatching(player, clock.now);

    vi.advanceTimersByTime(5_000);
    void player.play();
    vi.advanceTimersByTime(30_000);
    player.pause();
    vi.advanceTimersByTime(60_000);
    void player.play();
    vi.advanceTimersByTime(10_000);
    player.stall();
    vi.advanceTimersByTime(20_000);
    player.unstall();
    vi.advanceTimersByTime(5_000);

    expect(meter.watchedMs()).toBe(45_000);
  });

  it("counts what played up to a seek and nothing it skipped, forward or back", () => {
    const { clock, player } = playerOn();
    const meter = meterWatching(player, clock.now);

    void player.play();
    vi.advanceTimersByTime(10_400);
    player.seek(600_000);
    vi.advanceTimersByTime(4_000);

    expect(meter.watchedMs()).toBe(14_400);

    player.seek(30_000);
    vi.advanceTimersByTime(2_000);

    expect(meter.watchedMs()).toBe(16_400);
  });

  it("counts nothing for a sleep, whether the clock stops in it or the picture alone does", () => {
    const { clock, player } = playerOn();
    const meter = meterWatching(player, clock.now);

    void player.play();
    vi.advanceTimersByTime(10_000);
    clock.sleep(3_600_000);
    vi.advanceTimersByTime(5_000);

    expect(meter.watchedMs()).toBe(15_000);

    player.set({ frozen: true });
    vi.advanceTimersByTime(3_600_000);
    player.set({ frozen: false });
    vi.advanceTimersByTime(5_000);

    expect(meter.watchedMs()).toBe(20_000);
  });

  it("counts the wall time the picture played at a faster rate", () => {
    const { clock, player } = playerOn();
    const meter = meterWatching(player, clock.now);

    player.set({ rate: 2 });
    void player.play();
    vi.advanceTimersByTime(10_000);

    expect([player.positionMs(), meter.watchedMs()]).toEqual([20_000, 10_000]);
  });

  it("counts a position that moves in steps of a second in full", () => {
    const { clock, player } = playerOn();
    const meter = meterWatching(player, clock.now);

    player.stepMs = 1_000;
    vi.advanceTimersByTime(300);
    void player.play();
    vi.advanceTimersByTime(60_000);

    expect(meter.watchedMs()).toBeGreaterThanOrEqual(59_000);
    expect(meter.watchedMs()).toBeLessThanOrEqual(60_000);
  });

  it("keeps its count once stopped", () => {
    const { clock, player } = playerOn();
    const meter = meterWatching(player, clock.now);

    void player.play();
    vi.advanceTimersByTime(3_000);
    meter.stop();
    vi.advanceTimersByTime(3_000);

    expect(meter.watchedMs()).toBe(3_000);
  });

  type Step =
    | { readonly kind: "run"; readonly ms: number }
    | { readonly kind: "sleep"; readonly ms: number }
    | { readonly kind: "seek"; readonly toMs: number }
    | { readonly kind: "play" | "pause" | "stall" | "unstall" };

  const step: fc.Arbitrary<Step> = fc.oneof(
    fc.record({ kind: fc.constant("run" as const), ms: fc.integer({ min: 1, max: 20_000 }) }),
    fc.record({ kind: fc.constant("sleep" as const), ms: fc.integer({ min: 1, max: 60_000 }) }),
    fc.record({ kind: fc.constant("seek" as const), toMs: fc.integer({ min: 0, max: 7_200_000 }) }),
    fc.constantFrom(
      { kind: "play" } as const,
      { kind: "pause" } as const,
      { kind: "stall" } as const,
      { kind: "unstall" } as const,
    ),
  );

  it("never goes down, never counts more than played, and loses at most a second a seek", () => {
    fc.assert(
      fc.property(fc.array(step, { maxLength: 40 }), (steps) => {
        const { clock, player } = playerOn();
        const meter = meterWatching(player, clock.now);
        let played = 0;
        let seeks = 0;
        let last = 0;

        for (const each of steps) {
          if (each.kind === "run") {
            if (!player.paused && !player.buffering) played += each.ms;
            vi.advanceTimersByTime(each.ms);
          } else if (each.kind === "sleep") {
            clock.sleep(each.ms);
          } else if (each.kind === "seek") {
            seeks += 1;
            player.seek(each.toMs);
          } else if (each.kind === "play") {
            void player.play();
          } else if (each.kind === "pause") {
            player.pause();
          } else if (each.kind === "stall") {
            player.stall();
          } else {
            player.unstall();
          }

          const watched = meter.watchedMs();

          expect(watched).toBeGreaterThanOrEqual(last);
          last = watched;
        }

        meter.stop();
        expect(last).toBeLessThanOrEqual(played + 1e-6);
        expect(last).toBeGreaterThanOrEqual(played - seeks * 1_000 - 1e-6);
      }),
      { numRuns: 200 },
    );
  });
});

const start: ReportedStart = {
  file: { id: Brand.nominal<Report["fileId"]>()("file1") },
  playbackId: "playback-1",
  startedAt: 1_762_000_000_000,
};

/** `movies.play.report` that records each report and answers as `answer` says. */
const recordingReports = (answer: (report: Report) => Promise<Receipt>) => {
  const sent: Array<Report> = [];

  const report: ReportCall = (args) => {
    sent.push(args);

    return answer(args);
  };

  return { report, sent };
};

const applied = (): Promise<Receipt> => Promise.resolve({ applied: true, watched: false });

const events = (sent: ReadonlyArray<Report>) => sent.map((each) => [each.event, each.positionMs]);

const OFFSET = -new Date().getTimezoneOffset() || 0;

/** The viewing a report carries after `watchedMs` of playing, with playback in a group session. */
const sessionViewing = (watchedMs: number) => ({
  watchedMs,
  session: true,
  utcOffsetMinutes: OFFSET,
});

/** Reports `start` on `player`, counting on `clock`, with playback in a session or not. */
const startOf = (player: FakePlayer, clock: SleepingClock, report: ReportCall, session = false) =>
  reportProgress(report, start, player, { session: () => session, clock: clock.now });

describe("reportProgress", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reports every ten seconds while playing, with the start, the time watched, and the session", async () => {
    const { clock, player } = playerOn();
    const { report, sent } = recordingReports(applied);
    const stop = startOf(player, clock, report, true);

    await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS);
    expect(sent).toEqual([]);

    player.seek(12_345.6);
    void player.play();
    sent.length = 0;
    await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS);

    expect(sent).toEqual([
      {
        fileId: start.file.id,
        positionMs: 22_346,
        event: "tick",
        playbackId: "playback-1",
        startedAt: 1_762_000_000_000,
        viewing: sessionViewing(10_000),
      },
      {
        fileId: start.file.id,
        positionMs: 32_346,
        event: "tick",
        playbackId: "playback-1",
        startedAt: 1_762_000_000_000,
        viewing: sessionViewing(20_000),
      },
    ]);

    await stop();
  });

  it("reports pause, resume, seek, and end as they happen, and nothing for a stall", async () => {
    const { clock, player } = playerOn();
    const { report, sent } = recordingReports(applied);
    const stop = startOf(player, clock, report);

    player.seek(1_000);
    void player.play();
    player.stall();
    player.seek(5_000);
    player.pause();
    player.seek(60_000);
    player.emit("ended");

    expect(events(sent)).toEqual([
      ["seek", 1_000],
      ["resume", 1_000],
      ["seek", 5_000],
      ["pause", 5_000],
      ["seek", 60_000],
      ["ended", 60_000],
    ]);

    await stop();
  });

  it("reports where playback stopped and the time watched once, and nothing after", async () => {
    const { clock, player } = playerOn();
    const { report, sent } = recordingReports(applied);
    const stop = startOf(player, clock, report);

    player.seek(40_000);
    void player.play();
    sent.length = 0;
    await vi.advanceTimersByTimeAsync(2_000);
    await Promise.all([stop(), stop()]);

    player.emit("paused");
    await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS * 3);

    expect(sent.map((each) => [each.event, each.positionMs, each.viewing?.watchedMs])).toEqual([
      ["pause", 42_000, 2_000],
    ]);
  });

  it("skips a report that fails and carries the position and the time watched in the next one", async () => {
    const { clock, player } = playerOn();

    const { report, sent } = recordingReports((args) =>
      args.event === "seek" ? Promise.reject(new Error("offline")) : applied(),
    );

    const stop = startOf(player, clock, report);

    player.seek(5_000);
    void player.play();
    await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS);

    expect(sent.map((each) => [each.event, each.positionMs, each.viewing?.watchedMs])).toEqual([
      ["seek", 5_000, 0],
      ["resume", 5_000, 0],
      ["tick", 15_000, 10_000],
    ]);

    await stop();
  });

  it("stops waiting for the last report after two seconds", async () => {
    const { clock, player } = playerOn();
    const { report } = recordingReports(() => new Promise<Receipt>(() => undefined));
    let stopped = false;

    void startOf(player, clock, report)().finally(() => {
      stopped = true;
    });

    await vi.advanceTimersByTimeAsync(1_999);
    expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(stopped).toBe(true);
  });
});

describe("meterViewing", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("names a viewing by its start and keeps where the picture first played from", () => {
    const { clock, player } = playerOn();
    const startedAt = Date.now();
    const meter = meterViewing(player, clock.now);

    player.seek(600_000);
    void player.play();
    vi.advanceTimersByTime(20_000);
    player.pause();
    player.seek(900_000);
    void player.play();
    vi.advanceTimersByTime(5_000);
    meter.stop();
    vi.advanceTimersByTime(5_000);

    expect(meter.viewing()).toStrictEqual({
      startedAt,
      fromPositionMs: 600_000,
      watchedMs: 25_000,
      utcOffsetMinutes: OFFSET,
    });
  });
});
