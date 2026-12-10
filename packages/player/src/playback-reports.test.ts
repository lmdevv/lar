import { type ClientDiagnosticsRequest, PlayerObservation } from "@lar-media/contracts/diagnostics";
import { Predicate, Redacted } from "effect";
import { describe, expect, it } from "vitest";

import {
  engineFailed,
  makePlaybackReporter,
  REPORT_LIMITS,
  type ReportedPlayback,
} from "./playback-reports";

const BASE = "https://media.test";

const playback = (playbackId: string, ticket: string, startId = playbackId): ReportedPlayback => ({
  streamUrl: `${BASE}/media/music/stream/track1?ticket=${ticket}&p=original`,
  playbackId,
  startId,
});

const FIRST = playback("p1", "t1");

const RENEWED = playback("p2", "t2", "p1");

const stall = (positionSeconds: number): PlayerObservation =>
  PlayerObservation.cases.BufferingStarted.make({ positionSeconds });

const stallEnded = (positionSeconds: number): PlayerObservation =>
  PlayerObservation.cases.BufferingEnded.make({
    positionSeconds,
    durationMs: 2000,
    endedBy: "playing",
  });

const attached = PlayerObservation.cases.Attached.make({ mode: "direct", engine: "mse" });

const started = PlayerObservation.cases.StartupEnded.make({
  positionSeconds: 0,
  durationMs: 300,
  endedBy: "playing",
});

interface Sent {
  readonly mediaBaseUrl: string;
  readonly request: ClientDiagnosticsRequest;
  /** When it was sent, on the test's clock. */
  readonly at: number;
}

/** Reports over a clock the test moves, a timer it runs, and a media service that records. */
const reporting = (options: { readonly failSends?: boolean } = {}) => {
  const clock = { now: 1_000_000 };
  const sent: Array<Sent> = [];
  let scheduled: (() => void) | null = null;

  const reports = makePlaybackReporter({
    platform: "ios",
    now: () => clock.now,
    send: async (mediaBaseUrl, request) => {
      sent.push({ mediaBaseUrl, request, at: clock.now });

      if (options.failSends === true) throw new Error("The media service is away");
    },
    schedule: (run) => {
      scheduled = run;

      return () => {
        scheduled = null;
      };
    },
  });

  /** Runs the flush timer, as it runs out. */
  const tick = (): void => {
    scheduled?.();
  };

  return { reports, clock, sent, tick, waiting: () => scheduled !== null };
};

const observationsOf = (sent: ReadonlyArray<Sent>): ReadonlyArray<PlayerObservation> =>
  sent.flatMap(({ request }) => request.events.map((event) => event.observation));

const dropped = (count: number): PlayerObservation =>
  PlayerObservation.cases.EventsDropped.make({ count });

/** The events of each request one start stuck in a stall loop for five minutes sends. */
const stallLoopRequests = (failSends: boolean): ReadonlyArray<ReadonlyArray<PlayerObservation>> => {
  const { reports, clock, sent, tick } = reporting({ failSends });

  for (let second = 1; second <= 300; second += 1) {
    clock.now += 1000;

    if (second % 3 === 0) reports.report(FIRST, stall(second));

    if (second % 10 === 0) tick();
  }

  reports.flush();

  return sent.map(({ request }) => request.events.map((event) => event.observation));
};

describe("playback reports", () => {
  it("send each playback's events once the timer runs, under its ticket, naming the start", () => {
    const { reports, clock, sent, tick, waiting } = reporting();

    reports.report(FIRST, stall(1));
    clock.now += 2000;
    reports.report(RENEWED, stall(2));

    expect(sent).toHaveLength(0);
    expect(waiting()).toBe(true);

    clock.now += 500;
    tick();

    expect(sent.map(({ mediaBaseUrl }) => mediaBaseUrl)).toStrictEqual([BASE, BASE]);
    expect(sent.map(({ request }) => Redacted.value(request.token))).toStrictEqual(["t1", "t2"]);
    expect(sent.map(({ request }) => request.platform)).toStrictEqual(["ios", "ios"]);
    // The first playback names no start; a later one names the start's first.
    expect(sent.map(({ request }) => request.startId)).toStrictEqual([undefined, "p1"]);
    expect(sent.map(({ request }) => request.events.map((event) => event.ageMs))).toStrictEqual([
      [2500],
      [500],
    ]);
  });

  it("send at once on a flush, and nothing more once closed", () => {
    const { reports, sent } = reporting();

    reports.report(FIRST, stall(1));
    reports.flush();

    expect(sent).toHaveLength(1);

    reports.report(FIRST, stall(2));
    reports.close();
    reports.report(FIRST, stall(3));
    reports.flush();

    expect(sent.flatMap(({ request }) => request.events)).toHaveLength(2);
  });

  it("send one start stuck in a stall loop as a bounded number of lines, its count adding up", () => {
    const { reports, clock, sent, tick } = reporting();
    let reported = 0;

    const report = (observation: PlayerObservation): void => {
      reports.report(FIRST, observation);
      reported += 1;
    };

    report(attached);
    report(started);

    // A stall every 4 s for ten minutes, the timer running every 10 s as it does.
    for (let second = 1; second <= 600; second += 1) {
      clock.now += 1000;

      if (second % 4 === 0) {
        report(stall(second));
        report(stallEnded(second));
      }

      if (second % 10 === 0) tick();
    }

    const duringLoop = sent.length;

    expect(observationsOf(sent)).toHaveLength(REPORT_LIMITS.perStart - 1);
    expect(observationsOf(sent).some((event) => Predicate.isTagged(event, "EventsDropped"))).toBe(
      false,
    );

    // Nothing more goes out while the loop goes on, however long.
    for (let second = 0; second < 300; second += 1) {
      clock.now += 1000;
      report(stall(second));

      if (second % 10 === 0) tick();
    }

    expect(sent).toHaveLength(duringLoop);

    // The next start ends this one: its count goes out once, and adds up.
    reports.report(playback("p3", "t3"), stall(0));
    tick();
    tick();

    const ofFirst = observationsOf(
      sent.filter(({ request }) => Redacted.value(request.token) === "t1"),
    );

    expect(ofFirst).toHaveLength(REPORT_LIMITS.perStart);
    expect(ofFirst.at(-1)).toStrictEqual(dropped(reported - (REPORT_LIMITS.perStart - 1)));
  });

  it("send what a start left out as the page goes away, once", () => {
    const { reports, sent } = reporting();

    for (let index = 0; index < REPORT_LIMITS.perStart + 4; index += 1) {
      reports.report(FIRST, stall(index));
    }

    reports.flush();
    reports.flush();

    expect(
      observationsOf(sent).filter((event) => Predicate.isTagged(event, "EventsDropped")),
    ).toStrictEqual([dropped(5)]);
  });

  it("keep many short starts in a minute within the minute's lines, counts included", () => {
    const { reports, clock, sent, tick } = reporting();
    let reported = 0;

    // 46 starts of two events each in 53 s, as a listener pressing Next would make.
    for (let index = 0; index < 46; index += 1) {
      const start = playback(`s${String(index)}`, `t${String(index)}`);

      reports.report(start, attached);
      reports.report(start, started);
      reported += 2;
      clock.now += 1150;

      if (index % 9 === 8) tick();
    }

    // The timer goes on running, and the page goes away three minutes later.
    for (let second = 0; second < 180; second += 10) {
      clock.now += 10_000;
      tick();
    }

    reports.flush();

    const lines = sent.flatMap(({ request, at }) =>
      request.events.map((event) => ({ at: at - event.ageMs, observation: event.observation })),
    );

    for (const { at } of lines) {
      expect(
        lines.filter((line) => line.at >= at && line.at < at + 60_000).length,
      ).toBeLessThanOrEqual(REPORT_LIMITS.perMinute);
    }

    const counts = lines.flatMap(({ observation }) =>
      Predicate.isTagged(observation, "EventsDropped") ? [observation] : [],
    );

    // Counts that came due in a full minute go out as one, which says it holds earlier starts.
    expect(counts.some(({ earlierStarts }) => earlierStarts === true)).toBe(true);
    expect(
      lines.length - counts.length + counts.reduce((total, { count }) => total + count, 0),
    ).toBe(reported);
  });

  it("lose a batch the media service does not take, without sending it again or failing", async () => {
    const failing = stallLoopRequests(true);

    // The failed sends have settled, and nothing went out again.
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    expect(failing).toStrictEqual(stallLoopRequests(false));
    expect(failing.flat()).toHaveLength(REPORT_LIMITS.perStart);
  });

  it("send nothing for a stream with no ticket, as a copy on the device", () => {
    const { reports, sent, tick } = reporting();

    reports.report({ ...FIRST, streamUrl: "file:///copies/track1" }, stall(1));
    tick();

    expect(sent).toHaveLength(0);
  });

  it("leave a URL out of what an engine's failure says", () => {
    const failed = engineFailed(
      "avplayer",
      "network",
      "Could not load https://media.test/media/music/stream/track1?ticket=t1 (-1004)",
    );

    expect(failed).toStrictEqual(
      PlayerObservation.cases.PlayerError.make({
        source: "avplayer",
        kind: "network",
        detail: "Could not load <url> (-1004)",
        fatal: true,
      }),
    );
  });
});
