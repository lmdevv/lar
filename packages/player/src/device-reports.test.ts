import {
  DeviceObservation,
  type DeviceEventsRequest,
  type QueuedDeviceEvent,
} from "@lar-media/contracts/diagnostics";
import { Predicate } from "effect";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { DEVICE_REPORT_LIMITS, type LoadedPlayback, makeDeviceReporter } from "./device-reports";

const FIRST = "0f1e2d3c-4b5a-4968-8776-655443322110";

const RENEWED = "9a8b7c6d-5e4f-4321-8765-0fedcba98765";

const applied = (revision: number): DeviceObservation =>
  DeviceObservation.cases.ConnectRequest.make({
    revision,
    ask: "transport",
    outcome: "applied",
    lagMs: 120,
    heldMs: 1,
  });

const lead = DeviceObservation.cases.ConnectLead.make({ leading: true });

interface Line {
  /** When it was sent, on the reports' clock. */
  readonly at: number;
  readonly queued: QueuedDeviceEvent;
}

/**
 * Reports over a clock that only waits move, each timer run as the clock reaches it, to a media
 * service that records each line, with `loaded` as the device's loaded playback.
 */
const reporting = (
  options: { readonly failSends?: boolean; readonly loaded?: () => LoadedPlayback | null } = {},
) => {
  const clock = { now: 1_000_000 };
  const timers: Array<{ readonly at: number; readonly run: () => void; live: boolean }> = [];
  const lines: Array<Line> = [];
  const batches: Array<DeviceEventsRequest> = [];

  const reports = makeDeviceReporter({
    platform: "web",
    now: () => clock.now,
    loaded: options.loaded ?? (() => null),
    send: async (request) => {
      batches.push(request);

      for (const queued of request.events) lines.push({ at: clock.now, queued });

      if (options.failSends === true) throw new Error("The media service is away");

      return "sent";
    },
    schedule: (run, ms) => {
      const timer = { at: clock.now + ms, run, live: true };

      timers.push(timer);

      return () => {
        timer.live = false;
      };
    },
  });

  const nextDue = (until: number) =>
    timers.reduce<(typeof timers)[number] | undefined>(
      (soonest, timer) =>
        timer.live && timer.at <= until && (soonest === undefined || timer.at < soonest.at)
          ? timer
          : soonest,
      undefined,
    );

  /** Moves the clock on by `ms` and runs no timer, which the next `wait` runs once due. */
  const jump = (ms: number): void => {
    clock.now += ms;
  };

  /** Moves the clock on by `ms`, running each timer that comes due on the way. */
  const wait = (ms: number): void => {
    const until = clock.now + ms;
    let due = nextDue(until);

    while (due !== undefined) {
      due.live = false;
      clock.now = Math.max(clock.now, due.at);
      due.run();
      due = nextDue(until);
    }

    clock.now = until;
  };

  return { reports, clock, lines, batches, wait, jump };
};

const countsOf = (lines: ReadonlyArray<Line>): ReadonlyArray<number> =>
  lines.flatMap(({ queued }) =>
    Predicate.isTagged(queued.event, "EventsDropped") ? [queued.event.count] : [],
  );

/** The events `lines` stand for: each line once, and each count for the events it counted. */
const accountedFor = (lines: ReadonlyArray<Line>): number => {
  const counts = countsOf(lines);

  return lines.length - counts.length + counts.reduce((sum, count) => sum + count, 0);
};

/** The most lines any 60 s of `lines` holds. */
const busiestMinute = (lines: ReadonlyArray<Line>): number =>
  Math.max(
    0,
    ...lines.map(({ at }) => lines.filter((line) => line.at >= at && line.at < at + 60_000).length),
  );

/** One thing a host does with its reports. */
type Step =
  | {
      readonly kind: "report";
      /** Reports in a row, as a decision stuck in a loop makes. */
      readonly times: number;
    }
  | { readonly kind: "flush" }
  | { readonly kind: "wait"; readonly ms: number }
  /** The clock jumps on with no timer running meanwhile, as a laptop that slept wakes. */
  | { readonly kind: "jump"; readonly ms: number };

const stepArbitrary: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({ kind: fc.constant("report"), times: fc.integer({ min: 1, max: 60 }) }),
  },
  { weight: 2, arbitrary: fc.constant({ kind: "flush" } as const) },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("wait"),
      ms: fc.oneof(fc.integer({ min: 0, max: 5000 }), fc.integer({ min: 0, max: 300_000 })),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("jump"),
      ms: fc.integer({ min: 0, max: 3 * DEVICE_REPORT_LIMITS.maxAgeMs }),
    }),
  },
);

describe("device reports", () => {
  it("send each decision once the timer runs, naming the playback loaded then", () => {
    let loaded: LoadedPlayback | null = null;
    const { reports, lines, batches, wait } = reporting({ loaded: () => loaded });

    reports.report(lead);
    loaded = { playbackId: FIRST, startId: FIRST };
    reports.report(applied(1));
    loaded = { playbackId: RENEWED, startId: FIRST };
    reports.report(applied(2));
    // A song played from the device has no playback a line could name.
    loaded = { playbackId: "/music/Album/01 Song.flac", startId: "x" };
    reports.report(applied(3));

    expect(lines).toHaveLength(0);
    wait(DEVICE_REPORT_LIMITS.flushMs);

    expect(batches.map(({ platform, app }) => [platform, app])).toStrictEqual([["web", "music"]]);
    expect(lines.map(({ queued }) => queued)).toStrictEqual([
      { ageMs: 10_000, event: lead },
      { ageMs: 10_000, playbackId: FIRST, event: applied(1) },
      { ageMs: 10_000, playbackId: RENEWED, startId: FIRST, event: applied(2) },
      { ageMs: 10_000, event: applied(3) },
    ]);
  });

  it("send at once on a flush, and nothing more once closed", () => {
    const { reports, lines, wait } = reporting();

    reports.report(lead);
    reports.close();

    expect(lines).toHaveLength(1);
    reports.report(applied(1));
    reports.flush();
    wait(60_000);
    expect(lines).toHaveLength(1);
  });

  it("send a decision stuck in a loop as at most the minute's lines, its count adding up", () => {
    const { reports, lines, wait } = reporting();

    // A request taken ten times a second for five minutes.
    for (let tick = 1; tick <= 3000; tick += 1) {
      reports.report(applied(tick));
      wait(100);
    }

    wait(120_000);
    reports.flush();

    expect(busiestMinute(lines)).toBeLessThanOrEqual(DEVICE_REPORT_LIMITS.perMinute);
    expect(lines.length).toBeLessThanOrEqual(DEVICE_REPORT_LIMITS.perMinute * 8);
    expect(countsOf(lines).length).toBeGreaterThan(0);
    expect(accountedFor(lines)).toBe(3000);
  });

  it("count the events still queued once they are older than the media service takes", () => {
    const { reports, lines, jump } = reporting();

    reports.report(applied(1));
    reports.report(applied(2));
    jump(DEVICE_REPORT_LIMITS.maxAgeMs + 1);
    reports.flush();

    expect(lines.map(({ queued }) => queued.event)).toStrictEqual([
      DeviceObservation.cases.EventsDropped.make({ count: 2 }),
    ]);
  });

  it("lose a batch the media service does not take, and never break the decision that reported", async () => {
    const { reports, batches } = reporting({ failSends: true });

    reports.report(lead);
    reports.flush();
    await Promise.resolve();
    reports.flush();
    expect(batches).toHaveLength(1);

    const throwing = makeDeviceReporter({
      platform: "ios",
      now: () => 0,
      loaded: () => {
        throw new Error("The controller is gone");
      },
      send: () => {
        throw new Error("No network stack");
      },
      schedule: () => () => undefined,
    });

    expect(() => {
      throwing.report(lead);
      throwing.flush();
      throwing.close();
    }).not.toThrow();
  });

  it("keep every minute within its lines, and count each event left out once, whatever the host does", () => {
    fc.assert(
      fc.property(fc.array(stepArbitrary, { maxLength: 120 }), fc.boolean(), (steps, quietEnd) => {
        const { reports, lines, wait, jump } = reporting();
        let reported = 0;

        for (const step of steps) {
          if (step.kind === "report") {
            for (let time = 0; time < step.times; time += 1) {
              reported += 1;
              reports.report(applied(reported));
            }
          } else if (step.kind === "flush") {
            reports.flush();
          } else if (step.kind === "jump") {
            jump(step.ms);
          } else {
            wait(step.ms);
          }
        }

        // A quiet two minutes leave room for a count still waiting.
        if (quietEnd) wait(120_000);

        reports.close();

        expect(busiestMinute(lines)).toBeLessThanOrEqual(DEVICE_REPORT_LIMITS.perMinute);

        // Nothing is counted twice or made up; a count still waiting as the page goes is lost.
        if (quietEnd) expect(accountedFor(lines)).toBe(reported);
        else expect(accountedFor(lines)).toBeLessThanOrEqual(reported);
      }),
      { numRuns: 300 },
    );
  });
});
