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

interface Sent {
  readonly mediaBaseUrl: string;
  readonly request: ClientDiagnosticsRequest;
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
      sent.push({ mediaBaseUrl, request });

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

  it("cap what one start sends, and say how many events it left out", () => {
    const { reports, sent, tick } = reporting();

    for (let index = 0; index < REPORT_LIMITS.perStart + 5; index += 1) {
      reports.report(index % 2 === 0 ? FIRST : RENEWED, stall(index));
    }

    tick();
    const events = observationsOf(sent);

    expect(events.filter((event) => !Predicate.isTagged(event, "EventsDropped"))).toHaveLength(
      REPORT_LIMITS.perStart,
    );
    expect(events.filter((event) => Predicate.isTagged(event, "EventsDropped"))).toStrictEqual([
      dropped(5),
    ]);

    // Another start of a song sends its own.
    reports.report(playback("p3", "t3"), stall(0));
    tick();

    expect(observationsOf(sent.slice(-1))).toStrictEqual([stall(0)]);
  });

  it("cap what all starts send in a minute, and send again the minute after", () => {
    const { reports, clock, sent, tick } = reporting();

    for (let index = 0; index < REPORT_LIMITS.perMinute + 3; index += 1) {
      reports.report(playback(`s${String(index)}`, `t${String(index)}`), stall(0));
    }

    tick();

    expect(observationsOf(sent)).toStrictEqual([
      ...Array.from({ length: REPORT_LIMITS.perMinute }, () => stall(0)),
      dropped(1),
      dropped(1),
      dropped(1),
    ]);

    clock.now += 60_000;
    reports.report(FIRST, stall(0));
    tick();

    expect(observationsOf(sent.slice(-1))).toStrictEqual([stall(0)]);
  });

  it("lose a batch the media service does not take, without sending it again or failing", async () => {
    const { reports, sent, tick } = reporting({ failSends: true });

    expect(() => {
      reports.report(FIRST, stall(1));
      tick();
    }).not.toThrow();
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    tick();

    expect(sent).toHaveLength(1);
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
