import { Redacted, Result, Schema } from "effect";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  ClientDiagnosticsRequest,
  ClientPlatform,
  DeviceEventsRequest,
  MAX_DEVICE_EVENTS,
  MAX_DEVICE_SPAN_MS,
  MAX_PLAYBACK_RATE,
  MAX_SLEEP_TIMER_MINUTES,
  MAX_SUBTITLE_DELAY_MS,
  MIN_PLAYBACK_RATE,
  PlaybackDiagnostics,
  ViewerAction,
} from "./diagnostics";

/** A batch as a player sends it over the wire, parsed as the media service parses its body. */
const decodeBatch = Schema.decodeUnknownResult(Schema.toCodecJson(ClientDiagnosticsRequest));

const encodeBatch = Schema.encodeSync(Schema.toCodecJson(ClientDiagnosticsRequest));

const PLAYBACK = "0f1e2d3c-4b5a-4968-8776-655443322110";

/** A batch with every music event, with `fields` in place of its own. */
const musicBatch = <Fields extends object>(fields: Fields) => ({
  token: "t1.k1.media.1.2.play.track.song1.s.p.u.s.mac",
  platform: "web",
  startId: PLAYBACK,
  events: [
    {
      ageMs: 0,
      observation: {
        _tag: "StartupEnded",
        positionSeconds: 0,
        durationMs: 840,
        endedBy: "playing",
        stages: { negotiatedMs: 310 },
      },
    },
    { ageMs: 10, observation: { _tag: "BufferingStarted", positionSeconds: 61 } },
    {
      ageMs: 20,
      observation: {
        _tag: "BufferingEnded",
        positionSeconds: 61,
        durationMs: 2300,
        endedBy: "playing",
      },
    },
    {
      ageMs: 30,
      observation: {
        _tag: "PlayerError",
        source: "mse",
        kind: "decode",
        detail: "PIPELINE_ERROR_DECODE",
        fatal: true,
      },
    },
    {
      ageMs: 40,
      observation: {
        _tag: "Recovery",
        action: "transcode",
        reason: "the original failed (decode)",
      },
    },
    { ageMs: 50, observation: { _tag: "TicketRenewal", trigger: "refused", renewed: true } },
    {
      ageMs: 55,
      observation: { _tag: "TicketRenewal", trigger: "due", renewed: false, abandoned: true },
    },
    { ageMs: 60, observation: { _tag: "Unplayable", reason: "failed" } },
    { ageMs: 70, observation: { _tag: "EventsDropped", count: 12 } },
  ],
  ...fields,
});

const decodeBatchText = Schema.decodeUnknownResult(
  Schema.fromJsonString(Schema.toCodecJson(ClientDiagnosticsRequest)),
);

/** A batch of the one event whose JSON is `observation`, decoded from its JSON text. */
const one = (observation: string) =>
  decodeBatchText(
    `{"token":"t1.k1","platform":"web","events":[{"ageMs":0,"observation":${observation}}]}`,
  );

const decodeDevice = Schema.decodeUnknownResult(Schema.toCodecJson(DeviceEventsRequest), {
  onExcessProperty: "error",
});

const encodeDevice = Schema.encodeSync(Schema.toCodecJson(DeviceEventsRequest));

/** One of every decision a music device reports, in a batch from the music web app. */
const DEVICE_EVENTS = [
  {
    ageMs: 0,
    playbackId: PLAYBACK,
    event: {
      _tag: "ConnectRequest",
      revision: 7,
      ask: "load",
      outcome: "applied",
      lagMs: 240,
      heldMs: 3,
    },
  },
  {
    ageMs: 5,
    event: {
      _tag: "ConnectRequest",
      revision: 8,
      ask: "transport",
      outcome: "nothing-playing",
      lagMs: null,
      heldMs: 0,
    },
  },
  { ageMs: 10, event: { _tag: "ConnectSuperseded", requests: 2, revision: 9 } },
  { ageMs: 20, event: { _tag: "ConnectLead", leading: false } },
  { ageMs: 30, event: { _tag: "ConnectLocalQueue", local: true } },
  { ageMs: 40, event: { _tag: "MoveUnanswered", targetDeviceId: "k57abc123" } },
  {
    ageMs: 50,
    playbackId: PLAYBACK,
    startId: PLAYBACK,
    event: { _tag: "JamFollow", jamId: "jh7xyz", state: "blocked" },
  },
  {
    ageMs: 60,
    event: {
      _tag: "JamCorrections",
      jamId: "jh7xyz",
      windowMs: 30_000,
      seeks: 1,
      nudges: 4,
      samples: 60,
      medianDriftMs: 35,
      worstDriftMs: -210,
      ignoredEvents: 2,
      droppedClockSamples: 1,
      refusedMoves: 0,
    },
  },
  { ageMs: 70, event: { _tag: "LockScreenIgnored", press: "pause" } },
  { ageMs: 80, event: { _tag: "EventsDropped", count: 3 } },
];

/** A device batch of `events`, every one of them by default. */
const deviceBatch = (events: ReadonlyArray<unknown> = DEVICE_EVENTS) => ({
  platform: "web",
  app: "music",
  events,
});

/** A queued stale stop request held `heldMs` and `lagMs` late. */
const staleStop = (lagMs: number, heldMs: number) => ({
  ageMs: 0,
  event: { _tag: "ConnectRequest", revision: 1, ask: "stop", outcome: "stale", lagMs, heldMs },
});

describe("device diagnostics", () => {
  it("takes every decision a music device reports, and gives back what it was sent", () => {
    const decoded = decodeDevice(deviceBatch());

    expect(Result.isSuccess(decoded)).toBe(true);

    if (Result.isFailure(decoded)) return;

    expect(encodeDevice(decoded.success)).toEqual(deviceBatch());
  });

  it("refuses anything that could carry text: no free strings, no ids beyond core records", () => {
    const refused = [
      { ageMs: 0, event: { _tag: "JamFollow", jamId: "Jam Night", state: "following" } },
      { ageMs: 0, event: { _tag: "MoveUnanswered", targetDeviceId: "https://x.test/d" } },
      { ageMs: 0, playbackId: "Song Title", event: { _tag: "ConnectLead", leading: true } },
      { ageMs: 0, event: { _tag: "ConnectLead", leading: true, reason: "a title" } },
      { ageMs: 0, event: { _tag: "LockScreenIgnored", press: "seek" } },
      {
        ageMs: 0,
        event: {
          _tag: "ConnectRequest",
          revision: 1,
          ask: "load",
          outcome: "shrug",
          lagMs: 0,
          heldMs: 0,
        },
      },
    ];

    for (const event of refused) {
      expect(Result.isFailure(decodeDevice(deviceBatch([event]))), JSON.stringify(event)).toBe(
        true,
      );
    }
  });

  it("refuses a start without the playback it belongs to", () => {
    const orphan = { ageMs: 0, startId: PLAYBACK, event: { _tag: "ConnectLead", leading: true } };

    expect(Result.isFailure(decodeDevice(deviceBatch([orphan])))).toBe(true);
  });

  it("refuses spans past a day, an empty batch, a batch past its count, and a movies batch", () => {
    expect(Result.isSuccess(decodeDevice(deviceBatch([staleStop(-MAX_DEVICE_SPAN_MS, 0)])))).toBe(
      true,
    );
    expect(
      Result.isFailure(decodeDevice(deviceBatch([staleStop(MAX_DEVICE_SPAN_MS + 1, 0)]))),
    ).toBe(true);
    expect(Result.isFailure(decodeDevice(deviceBatch([staleStop(0, -1)])))).toBe(true);
    expect(Result.isFailure(decodeDevice(deviceBatch([])))).toBe(true);
    expect(
      Result.isFailure(
        decodeDevice(
          deviceBatch(Array.from({ length: MAX_DEVICE_EVENTS + 1 }, () => staleStop(0, 0))),
        ),
      ),
    ).toBe(true);
    expect(Result.isFailure(decodeDevice({ ...deviceBatch(), app: "movies" }))).toBe(true);
  });

  it("takes any playback id a music ticket signs, with the start it goes on with", async () => {
    await fc.assert(
      fc.property(fc.uuid(), fc.uuid(), (playbackId, startId) =>
        Result.isSuccess(
          decodeDevice(
            deviceBatch([
              { ageMs: 0, playbackId, startId, event: { _tag: "ConnectLead", leading: true } },
            ]),
          ),
        ),
      ),
    );
  });
});

describe("music diagnostics", () => {
  it("takes a music player's batch: every music event, the start it continues, no buffered amount", () => {
    const sent = musicBatch({});
    const decoded = decodeBatch(sent);

    expect(Result.isSuccess(decoded)).toBe(true);

    if (Result.isFailure(decoded)) return;

    expect(decoded.success.startId).toBe(PLAYBACK);
    expect(decoded.success.events).toHaveLength(sent.events.length);

    // What the player sends is what the service reads back, the token kept out of sight.
    expect(Redacted.value(decoded.success.token)).toBe(sent.token);
    expect(encodeBatch(decoded.success)).toEqual(sent);
  });

  it("takes a start's first playback, which names no start", () => {
    const { startId: _, ...first } = musicBatch({});

    expect(Result.isSuccess(decodeBatch(first))).toBe(true);
  });

  it("refuses a start that is no playback id, so no other text rides in it", () => {
    for (const startId of ["", "Song Title", "a".repeat(65), "p1&ticket=x", "/music/a.flac"]) {
      expect(Result.isFailure(decodeBatch(musicBatch({ startId }))), startId).toBe(true);
    }
  });

  it("refuses music events outside their closed sets", () => {
    expect(Result.isSuccess(one(JSON.stringify({ _tag: "Unplayable", reason: "refused" })))).toBe(
      true,
    );
    expect(
      Result.isFailure(
        one(JSON.stringify({ _tag: "TicketRenewal", trigger: "later", renewed: true })),
      ),
    ).toBe(true);
    expect(
      Result.isFailure(
        one(
          JSON.stringify({
            _tag: "TicketRenewal",
            trigger: "due",
            renewed: false,
            abandoned: false,
          }),
        ),
      ),
    ).toBe(true);
    expect(Result.isFailure(one(JSON.stringify({ _tag: "Unplayable", reason: "skipped" })))).toBe(
      true,
    );
    expect(Result.isFailure(one(JSON.stringify({ _tag: "EventsDropped", count: 0 })))).toBe(true);
    expect(
      Result.isFailure(one(JSON.stringify({ _tag: "Recovery", action: "shrug", reason: "x" }))),
    ).toBe(true);
    expect(
      Result.isFailure(
        one(
          JSON.stringify({
            _tag: "PlayerError",
            source: "vlc",
            kind: "decode",
            detail: "",
            fatal: true,
          }),
        ),
      ),
    ).toBe(true);
  });

  it("takes Apple hardware model identifiers on Attached and refuses any other text", () => {
    for (const deviceModel of ["AppleTV5,3", "AppleTV14,1", "iPhone15,2", "iPad13,16"]) {
      expect(
        Result.isSuccess(
          one(
            JSON.stringify({
              _tag: "Attached",
              mode: "transcode-nvenc",
              engine: "avplayer",
              deviceModel,
            }),
          ),
        ),
        deviceModel,
      ).toBe(true);
    }

    for (const deviceModel of [
      "",
      "x86_64",
      "arm64",
      "Simulator",
      "AppleTV5,3 extra",
      "Mac15,3",
      "iPhone15,2\n",
      "Living Room TV",
    ]) {
      expect(
        Result.isFailure(
          one(
            JSON.stringify({
              _tag: "Attached",
              mode: "remux",
              engine: "avplayer",
              deviceModel,
            }),
          ),
        ),
        deviceModel,
      ).toBe(true);
    }
  });

  it("names the app whose playback a timeline shows", () => {
    const timeline = {
      sessionId: PLAYBACK,
      firstSeenAt: 1,
      lastSeenAt: 2,
      platform: "ios",
      counts: {
        streams: 1,
        stalls: 0,
        stalledMs: 0,
        slowSegments: 0,
        failedRequests: 0,
        playerErrors: 0,
        recoveries: 0,
        slowFragments: 0,
        droppedFrames: 0,
      },
      drift: { status: "not-measured", reason: "A song has no picture" },
      missing: [],
      truncated: false,
      entries: [
        {
          at: 1,
          sessionId: PLAYBACK,
          source: "player",
          kind: "ticket-renewal",
          level: "INFO",
          streamId: null,
          summary: "Renewed",
          details: {},
        },
      ],
    };

    const decode = Schema.decodeUnknownResult(Schema.toCodecJson(PlaybackDiagnostics));

    expect(Result.isSuccess(decode({ ...timeline, app: "music" }))).toBe(true);
    expect(Result.isFailure(decode({ ...timeline, app: "account" }))).toBe(true);
    expect(Schema.decodeSync(ClientPlatform)("tvos")).toBe("tvos");

    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(PlaybackDiagnostics)({
          ...timeline,
          platform: "tvos",
          app: "music",
        }),
      ),
    ).toBe(true);
  });
});

const strictBatch = Schema.decodeUnknownResult(Schema.toCodecJson(ClientDiagnosticsRequest), {
  onExcessProperty: "error",
});

const viewerEvent = <Action>(action: Action, positionSeconds = 723) => ({
  ageMs: 0,
  observation: { _tag: "ViewerActed", positionSeconds, action },
});

const viewerBatch = <Event>(events: ReadonlyArray<Event>) => ({
  token: "playback-token",
  platform: "web",
  events,
});

describe("viewer action diagnostics", () => {
  it("round-trips every viewer action a movies player reports", () => {
    const actions: ReadonlyArray<ViewerAction> = [
      ViewerAction.cases.Play.make({}),
      ViewerAction.cases.Pause.make({ by: "viewer" }),
      ViewerAction.cases.Pause.make({ by: "sleep-timer" }),
      ViewerAction.cases.Pause.make({ by: "still-watching" }),
      ViewerAction.cases.Seek.make({ toSeconds: 850 }),
      ViewerAction.cases.Skip.make({ segment: "intro", toSeconds: 90 }),
      ViewerAction.cases.Skip.make({ segment: "recap", toSeconds: 120 }),
      ViewerAction.cases.Skip.make({ segment: "preview", toSeconds: 45 }),
      ViewerAction.cases.Skip.make({ segment: "commercial", toSeconds: 1080 }),
      ViewerAction.cases.Quality.make({ choice: "auto" }),
      ViewerAction.cases.Quality.make({ choice: "original" }),
      ViewerAction.cases.Quality.make({ choice: "1080p" }),
      ViewerAction.cases.Quality.make({ choice: "720p" }),
      ViewerAction.cases.Quality.make({ choice: "480p" }),
      ViewerAction.cases.Speed.make({ rate: MIN_PLAYBACK_RATE }),
      ViewerAction.cases.Speed.make({ rate: 1.25 }),
      ViewerAction.cases.Speed.make({ rate: MAX_PLAYBACK_RATE }),
      ViewerAction.cases.AudioTrack.make({ streamIndex: 1 }),
      ViewerAction.cases.AudioTrack.make({ streamIndex: 2, language: "eng" }),
      ViewerAction.cases.Subtitles.make({ track: null }),
      ViewerAction.cases.Subtitles.make({
        track: { source: "embedded", streamIndex: 3, language: "spa" },
      }),
      ViewerAction.cases.Subtitles.make({ track: { source: "embedded", streamIndex: 4 } }),
      ViewerAction.cases.Subtitles.make({ track: { source: "sidecar", language: "eng" } }),
      ViewerAction.cases.Subtitles.make({ track: { source: "sidecar" } }),
      ViewerAction.cases.SubtitleDelay.make({ delayMs: -MAX_SUBTITLE_DELAY_MS }),
      ViewerAction.cases.SubtitleDelay.make({ delayMs: 0 }),
      ViewerAction.cases.SubtitleDelay.make({ delayMs: MAX_SUBTITLE_DELAY_MS }),
      ViewerAction.cases.SubtitleBurnIn.make({ on: true }),
      ViewerAction.cases.SubtitleBurnIn.make({ on: false }),
      ViewerAction.cases.SleepTimer.make({ choice: 1 }),
      ViewerAction.cases.SleepTimer.make({ choice: MAX_SLEEP_TIMER_MINUTES }),
      ViewerAction.cases.SleepTimer.make({ choice: "item-end" }),
      ViewerAction.cases.SleepTimer.make({ choice: "off" }),
      ViewerAction.cases.Episode.make({ how: "next-button" }),
      ViewerAction.cases.Episode.make({ how: "previous-button" }),
      ViewerAction.cases.Episode.make({ how: "play-next" }),
      ViewerAction.cases.Episode.make({ how: "countdown" }),
      ViewerAction.cases.Episode.make({ how: "list" }),
      ViewerAction.cases.Version.make({}),
      ViewerAction.cases.Retry.make({}),
      ViewerAction.cases.LowerQuality.make({}),
    ];

    const sent = viewerBatch(actions.map((action) => viewerEvent(action)));
    const decoded = strictBatch(sent);

    expect(Result.isSuccess(decoded)).toBe(true);

    if (Result.isFailure(decoded)) return;

    expect(encodeBatch(decoded.success)).toEqual(sent);
  });

  it("refuses out-of-bounds values, free text, excess fields, and invalid subtitle shapes", () => {
    const refused = [
      viewerEvent({ _tag: "Play" }, -1),
      viewerEvent({ _tag: "Play", title: "Dune" }),
      viewerEvent({ _tag: "Pause", by: "auto" }),
      viewerEvent({ _tag: "Seek", toSeconds: -5 }),
      viewerEvent({ _tag: "Skip", segment: "credits", toSeconds: 100 }),
      viewerEvent({ _tag: "Skip", segment: "intro", toSeconds: -1 }),
      viewerEvent({ _tag: "Quality", choice: "4k" }),
      viewerEvent({ _tag: "Speed", rate: MIN_PLAYBACK_RATE - 0.1 }),
      viewerEvent({ _tag: "Speed", rate: MAX_PLAYBACK_RATE + 0.1 }),
      viewerEvent({ _tag: "AudioTrack", streamIndex: -1 }),
      viewerEvent({ _tag: "AudioTrack", streamIndex: 1.5 }),
      viewerEvent({ _tag: "AudioTrack", streamIndex: 1, language: "" }),
      viewerEvent({ _tag: "AudioTrack", streamIndex: 1, language: "a".repeat(17) }),
      viewerEvent({ _tag: "AudioTrack", streamIndex: 1, title: "Director's Commentary" }),
      viewerEvent({ _tag: "Subtitles", track: { source: "embedded" } }),
      viewerEvent({ _tag: "Subtitles", track: { source: "sidecar", streamIndex: 3 } }),
      viewerEvent({ _tag: "Subtitles", track: { source: "sidecar", language: "" } }),
      viewerEvent({ _tag: "Subtitles", track: { source: "sidecar", language: "a".repeat(17) } }),
      viewerEvent({ _tag: "SubtitleDelay", delayMs: MAX_SUBTITLE_DELAY_MS + 1 }),
      viewerEvent({ _tag: "SubtitleDelay", delayMs: -MAX_SUBTITLE_DELAY_MS - 1 }),
      viewerEvent({ _tag: "SubtitleDelay", delayMs: 12.5 }),
      viewerEvent({ _tag: "SleepTimer", choice: 0 }),
      viewerEvent({ _tag: "SleepTimer", choice: MAX_SLEEP_TIMER_MINUTES + 1 }),
      viewerEvent({ _tag: "SleepTimer", choice: 15.5 }),
      viewerEvent({ _tag: "SleepTimer", choice: "tomorrow" }),
      viewerEvent({ _tag: "Episode", how: "autoplay" }),
    ];

    for (const event of refused) {
      expect(Result.isFailure(strictBatch(viewerBatch([event]))), JSON.stringify(event)).toBe(true);
    }
  });

  it("accepts viewer-acted as a timeline entry kind", () => {
    const timeline = {
      sessionId: PLAYBACK,
      app: "movies" as const,
      firstSeenAt: 1,
      lastSeenAt: 2,
      platform: "tvos" as const,
      counts: {
        streams: 1,
        stalls: 0,
        stalledMs: 0,
        slowSegments: 0,
        failedRequests: 0,
        playerErrors: 0,
        recoveries: 0,
        slowFragments: 0,
        droppedFrames: 0,
      },
      drift: { status: "not-measured" as const, reason: "No drift" },
      missing: [],
      truncated: false,
      entries: [
        {
          at: 1,
          sessionId: PLAYBACK,
          source: "player" as const,
          kind: "viewer-acted" as const,
          level: "INFO" as const,
          streamId: null,
          summary: "Paused at 12:03",
          details: { action: "pause", by: "viewer", positionSeconds: 723 },
        },
      ],
    };

    expect(
      Result.isSuccess(Schema.decodeResult(Schema.toCodecJson(PlaybackDiagnostics))(timeline)),
    ).toBe(true);
  });
});
