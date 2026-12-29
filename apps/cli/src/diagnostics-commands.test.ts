import { DeviceDiagnostics, PlaybackDiagnostics } from "@lar-media/contracts/diagnostics";
import { Option, Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  formatLogLine,
  parseDuration,
  parseInstant,
  parseLevel,
  renderDeviceLines,
  renderTimeline,
} from "./diagnostics-commands";

describe("log flags", () => {
  it("reads durations in milliseconds, seconds, minutes, hours, and days", () => {
    expect(parseDuration("500ms")).toStrictEqual(Option.some(500));
    expect(parseDuration("1.5s")).toStrictEqual(Option.some(1500));
    expect(parseDuration("15m")).toStrictEqual(Option.some(900_000));
    expect(parseDuration("2h")).toStrictEqual(Option.some(7_200_000));
    expect(parseDuration("1d")).toStrictEqual(Option.some(86_400_000));
    expect(Option.isNone(parseDuration("15"))).toBe(true);
    expect(Option.isNone(parseDuration("soon"))).toBe(true);
  });

  it("reads an instant as a duration ago or as a time", () => {
    const now = Date.UTC(2026, 9, 21, 20);

    expect(parseInstant("15m", now)).toStrictEqual(Option.some(now - 900_000));
    expect(parseInstant("2026-10-21T19:00:00Z", now)).toStrictEqual(
      Option.some(Date.UTC(2026, 9, 21, 19)),
    );
    expect(Option.isNone(parseInstant("yesterday-ish", now))).toBe(true);
  });

  it("reads levels in any case", () => {
    expect(parseLevel("warn")).toStrictEqual(Option.some("WARN"));
    expect(parseLevel("Warning")).toStrictEqual(Option.some("WARN"));
    expect(parseLevel("ERROR")).toStrictEqual(Option.some("ERROR"));
    expect(Option.isNone(parseLevel("loud"))).toBe(true);
  });
});

describe("log lines for people", () => {
  it("never prints a control character a player sent, such as a terminal escape", () => {
    const line = JSON.stringify({
      message: "Player.error",
      level: "WARN",
      timestamp: "2026-10-21T20:01:02.123Z",
      annotations: { detail: "\u001b[2Jcleared", kind: "x\u0007y" },
      spans: {},
    });

    const printed = formatLogLine(line);

    expect(printed).not.toMatch(/\p{Cc}/u);
    expect(printed).toContain(String.raw`detail="\u001b[2Jcleared"`);
  });

  it("prints time, level, event, and fields, quoting text with spaces", () => {
    const line = JSON.stringify({
      message: "MediaRoutes.slow_segment",
      level: "WARN",
      timestamp: "2026-10-21T20:01:02.123Z",
      annotations: { sessionId: "s1", elapsedMs: 32_900, reason: "two words", file: null },
      spans: {},
    });

    const printed = formatLogLine(line);

    expect(printed).toMatch(
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.123 WARN  MediaRoutes\.slow_segment/u,
    );
    expect(printed).toContain('sessionId=s1 elapsedMs=32900 reason="two words"');
    expect(printed).not.toContain("file=");
  });

  it("indents a failure's cause and leaves other lines as they are", () => {
    const line = JSON.stringify({
      message: "Backups.failed",
      level: "ERROR",
      timestamp: "2026-10-21T20:01:02.123Z",
      annotations: {},
      cause: "Error: disk full\n    at backup",
    });

    expect(formatLogLine(line).split("\n").slice(1)).toStrictEqual([
      "    Error: disk full",
      "        at backup",
    ]);
    expect(formatLogLine("not json")).toBe("not json");
  });
});

describe("the playback timeline for people", () => {
  const diagnostics = Schema.decodeSync(PlaybackDiagnostics)({
    sessionId: "session_a",
    app: "movies",
    firstSeenAt: Date.UTC(2026, 9, 21, 20),
    lastSeenAt: Date.UTC(2026, 9, 21, 20, 47),
    platform: "web",
    counts: {
      streams: 1,
      stalls: 1,
      stalledMs: 31_000,
      slowSegments: 1,
      failedRequests: 0,
      playerErrors: 0,
      recoveries: 0,
      slowFragments: 0,
      droppedFrames: 0,
    },
    drift: { status: "not-measured", reason: "No player reports audio/video sync." },
    missing: ["Dropped frames: AVPlayer does not report them."],
    truncated: false,
    entries: [
      {
        at: Date.UTC(2026, 9, 21, 20, 1),
        sessionId: "session_a",
        source: "server",
        kind: "slow-segment",
        level: "WARN",
        streamId: "s1",
        summary: "Segment 12 took 32.9 s: encoder 31.0 s, disk 3 ms, network 1.9 s",
        details: {},
      },
    ],
  });

  it("sums up, says what is not measured or missing, then lists the events", () => {
    const printed = renderTimeline(diagnostics);

    expect(printed).toContain("Playback session session_a (web)");
    expect(printed).toContain("1 stream, 1 stall (31.0 s), 1 slow segment");
    expect(printed).toContain("Audio/video drift: not measured.");
    expect(printed).toContain("  - Dropped frames: AVPlayer does not report them.");
    expect(printed).toMatch(/server +WARN +slow-segment +Segment 12 took 32\.9 s/u);
  });

  it("prints viewer actions in the playback timeline", () => {
    const printed = renderTimeline(
      Schema.decodeSync(PlaybackDiagnostics)({
        ...Schema.encodeSync(PlaybackDiagnostics)(diagnostics),
        entries: [
          {
            at: Date.UTC(2026, 9, 21, 20, 1),
            sessionId: "session_a",
            source: "player",
            kind: "viewer-acted",
            level: "INFO",
            streamId: "s1",
            summary: "Chose 480p at 12:03",
            details: { action: "quality", choice: "480p", positionSeconds: 723 },
          },
        ],
      }),
    );

    expect(printed).toMatch(/player +INFO +viewer-acted +Chose 480p at 12:03/u);
  });

  it("prints a measured drift with its median, worst, and how it was measured", () => {
    const printed = renderTimeline({
      ...diagnostics,
      drift: {
        status: "measured",
        method: "video-frame-vs-media-clock",
        samples: 54,
        medianMs: -12,
        worstMs: -41,
      },
    });

    expect(printed).toContain(
      "Audio/video drift: median -12 ms, worst -41 ms over 54 samples (video frame against the media clock; negative means the picture trails the sound)",
    );
  });

  it("prints a song's start with its playbacks numbered, and no movie counts or drift", () => {
    const at = Date.UTC(2026, 9, 21, 20, 1);

    const entry = (
      offsetMs: number,
      sessionId: string,
      source: "server" | "player",
      kind: "stream-started" | "ticket-renewal" | "player-error",
      summary: string,
    ) => ({
      at: at + offsetMs,
      sessionId,
      source,
      kind,
      level: "INFO" as const,
      streamId: null,
      summary,
      details: {},
    });

    const printed = renderTimeline(
      Schema.decodeSync(PlaybackDiagnostics)({
        ...Schema.encodeSync(PlaybackDiagnostics)(diagnostics),
        sessionId: "first-start",
        app: "music",
        counts: { ...diagnostics.counts, streams: 2, stalls: 0, stalledMs: 0, slowSegments: 0 },
        drift: { status: "not-measured", reason: "A song has no picture." },
        missing: [],
        entries: [
          entry(0, "first-start", "server", "stream-started", "Stream requested: original"),
          entry(900, "first-start", "player", "player-error", "mse network error (fatal)"),
          entry(950, "first-start", "player", "ticket-renewal", "Renewed the stream's ticket"),
          entry(1000, "renewed-start", "server", "stream-started", "Stream requested: original"),
        ],
      }),
    );

    expect(printed).toContain("Song start first-start (web)");
    expect(printed).toContain(
      "2 playbacks, 2 stream requests, 0 stalls (0.0 s), 0 failed requests, 0 player errors, 0 recoveries",
    );
    expect(printed).not.toContain("drift");
    expect(printed).not.toContain("segment");
    expect(printed).toContain("Playbacks:\n  #1  first-start\n  #2  renewed-start");
    expect(printed).toMatch(/#1 +player +INFO +ticket-renewal +Renewed the stream's ticket/u);
    expect(printed).toMatch(/#2 +server +INFO +stream-started +Stream requested: original/u);
  });
});

describe("a person's device decisions for people", () => {
  const decode = Schema.decodeSync(DeviceDiagnostics);

  it("prints each decision with its device, platform, level, kind, and loaded playback", () => {
    const printed = renderDeviceLines(
      decode({
        entries: [
          {
            at: Date.UTC(2026, 9, 21, 20, 1),
            deviceId: "devicephone",
            platform: "web",
            playbackId: "first-start",
            kind: "connect-request",
            level: "INFO",
            summary: "Connect request #4 (transport) applied; held 2 ms, 180 ms after it was made",
            details: { revision: 4 },
          },
          {
            at: Date.UTC(2026, 9, 21, 20, 2),
            deviceId: null,
            platform: "ios",
            playbackId: null,
            kind: "jam-state",
            level: "WARN",
            summary: "Following the Jam's clock",
            details: {},
          },
        ],
        truncated: false,
      }),
    ).split("\n");

    expect(printed).toHaveLength(2);
    expect(printed[0]).toMatch(
      /devicephone {2}web {2}INFO {3}connect-request {2}Connect request #4 \(transport\) applied; held 2 ms, 180 ms after it was made \(playback first-start\)$/u,
    );
    expect(printed[1]).toMatch(/ - +ios +WARN +jam-state +Following the Jam's clock$/u);
  });

  it("says when there is nothing for the window, and when older decisions match too", () => {
    expect(renderDeviceLines(decode({ entries: [], truncated: false }))).toBe(
      "No Connect or Jam decisions from your devices in the retained logs for that time.",
    );
    expect(renderDeviceLines(decode({ entries: [], truncated: true }))).toMatch(
      /^Older decisions match too: narrow the window/u,
    );
  });
});
