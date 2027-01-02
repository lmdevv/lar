import { assert, describe, it } from "@effect/vitest";
import {
  type ClientDiagnosticEvent,
  ClientDiagnosticsRequest,
  type LogRecord,
  PlayerObservation,
  ViewerAction,
} from "@lar-media/contracts/diagnostics";
import { PlaybackSessionId } from "@lar-media/contracts/ids";
import { StreamId } from "@lar-media/contracts/media-playback";
import {
  Duration,
  Effect,
  Layer,
  Logger,
  Option,
  Predicate,
  Redacted,
  Result,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";

import { decodeRecord } from "../logging/log-query.ts";
import * as PlaybackToken from "../playback/playback-grants.ts";
import * as StreamOwners from "../playback/stream-owners.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import { signTestToken, testTokensLayer } from "../testing/test-tokens.ts";
import * as TestSessions from "../testing/test-sessions.ts";
import * as ClientDiagnostics from "./client-events.ts";
import { LogEvent } from "./log-events.ts";
import { sessionsOf, timelineOf } from "./timeline.ts";

const recorderLayer = ClientDiagnostics.layer.pipe(
  Layer.provideMerge(testTokensLayer),
  Layer.provideMerge(StreamOwners.layer),
  Layer.provideMerge(TestSessions.layer),
  Layer.provide(testConfigLayer({})),
  Layer.orDie,
);

const recording = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    ClientDiagnostics.Service | PlaybackToken.Service | StreamOwners.Service | TestSessions.Service
  >,
) =>
  Effect.gen(function* () {
    const logged: Array<LogRecord> = [];

    const capture = Logger.map(Logger.formatJson, (line) => {
      logged.push(...Option.toArray(decodeRecord(line)));
    });

    const context = yield* Layer.build(Layer.merge(recorderLayer, Logger.layer([capture])));
    const result = yield* effect.pipe(Effect.provideContext(context));

    return { result, logged };
  }).pipe(Effect.scoped);

const batch = (
  events: ReadonlyArray<ClientDiagnosticEvent>,
  sid = "session_test",
): ClientDiagnosticsRequest => ({
  token: Redacted.make(signTestToken({ fid: "file_1", sid })),
  platform: "web",
  events,
});

const stall: ClientDiagnosticEvent = {
  ageMs: 2000,
  observation: PlayerObservation.cases.BufferingEnded.make({
    positionSeconds: 70,
    bufferedAheadSeconds: 0,
    durationMs: 31_000,
    endedBy: "playing",
  }),
};

const startup = (durationMs: number): ClientDiagnosticEvent => ({
  ageMs: 0,
  observation: PlayerObservation.cases.StartupEnded.make({
    positionSeconds: 0,
    durationMs,
    endedBy: "playing",
  }),
});

const fragment = (durationMs: number, index?: number): ClientDiagnosticEvent => {
  const loaded = { segment: index ?? 99, durationMs, firstByteMs: 20, bytes: 1000 };

  return {
    ageMs: 0,
    observation: PlayerObservation.cases.FragmentLoaded.make(
      index === undefined ? loaded : { ...loaded, index },
    ),
  };
};

const recorded = (events: ReadonlyArray<ClientDiagnosticEvent>) =>
  Effect.map(
    recording(
      Effect.flatMap(ClientDiagnostics.Service, (recorder) => recorder.record(batch(events))),
    ),
    ({ logged }) => logged,
  );

const timelineFrom = (logged: ReadonlyArray<LogRecord>) =>
  Option.getOrThrow(timelineOf(PlaybackSessionId.make("session_test"), logged, false));

describe("client diagnostics", () => {
  it.live("logs each event under its player name with the verified session and account", () =>
    Effect.gen(function* () {
      const before = Date.now();

      const { logged } = yield* recording(
        Effect.flatMap(ClientDiagnostics.Service, (recorder) =>
          recorder.record(
            batch([
              {
                ageMs: 5000,
                observation: PlayerObservation.cases.Attached.make({
                  mode: "remux",
                  engine: "hls.js",
                }),
              },
              stall,
              {
                ageMs: 0,
                observation: PlayerObservation.cases.FragmentLoaded.make({
                  segment: 13,
                  durationMs: 90,
                  firstByteMs: 20,
                  bytes: 1000,
                }),
              },
              {
                ageMs: 0,
                observation: PlayerObservation.cases.PlayerError.make({
                  source: "hls.js",
                  kind: "fragLoadError",
                  detail: "HTTP 404 for https://media/x.m4s?token=v1.abc.def",
                  fatal: true,
                  status: 404,
                }),
              },
            ]),
          ),
        ),
      );

      assert.deepStrictEqual(
        logged.map((entry) => [entry.message, entry.level]),
        [
          [LogEvent.playerAttached, "INFO"],
          [LogEvent.bufferingEnded, "WARN"],
          [LogEvent.playerError, "ERROR"],
        ],
      );

      const ended = logged[1]?.annotations ?? {};

      assert.deepInclude(ended, {
        sessionId: "session_test",
        userId: "user_test",
        platform: "web",
        source: "player",
        stalledMs: 31_000,
      });

      const reported = ended["occurredAt"];
      const occurred = Predicate.isString(reported) ? Date.parse(reported) : Number.NaN;

      assert.isAtLeast(occurred, before - 2000);
      assert.isAtMost(occurred, Date.now() - 2000);
    }),
  );

  it.live("logs a startup as no stall, and a slow one as a warning", () =>
    Effect.gen(function* () {
      const { logged } = yield* recording(
        Effect.flatMap(ClientDiagnostics.Service, (recorder) =>
          recorder.record(batch([startup(300), startup(12_000)])),
        ),
      );

      assert.deepStrictEqual(
        logged.map((entry) => [
          entry.message,
          entry.level,
          entry.annotations["startupMs"],
          entry.annotations["endedBy"],
          entry.annotations["stalledMs"],
        ]),
        [
          [LogEvent.startupEnded, "INFO", 300, "playing", undefined],
          [LogEvent.startupEnded, "WARN", 12_000, "playing", undefined],
        ],
      );
    }),
  );

  it.live("takes the last events of a session that has already ended", () =>
    Effect.gen(function* () {
      const { logged } = yield* recording(
        Effect.gen(function* () {
          yield* (yield* TestSessions.Service).end("session_test");

          const tokens = yield* PlaybackToken.Service;
          const refused = yield* Effect.flip(tokens.verify(batch([]).token, PlaybackToken.PLAY));

          assert.isTrue(Predicate.isTagged(refused, "PlaybackSessionEnded"));
          yield* (yield* ClientDiagnostics.Service).record(batch([stall]));
        }),
      );

      assert.strictEqual(logged.length, 1);
    }),
  );

  it.live("refuses a token it did not sign", () =>
    Effect.gen(function* () {
      const { result } = yield* recording(
        Effect.flatMap(ClientDiagnostics.Service, (recorder) =>
          recorder
            .record({
              token: Redacted.make("v1.forged.token"),
              platform: "web",
              events: [stall],
            })
            .pipe(Effect.flip),
        ),
      );

      assert.isTrue(Predicate.isTagged(result, "PlaybackTokenInvalid"));
    }),
  );

  it.live("files an event under its stream only when the stream is the session's", () =>
    Effect.gen(function* () {
      const own = StreamId.make("AAAAAAAAAAAAAAAAAAAAAA");
      const ended = StreamId.make("BBBBBBBBBBBBBBBBBBBBBB");
      const others = StreamId.make("CCCCCCCCCCCCCCCCCCCCCC");

      const { logged } = yield* recording(
        Effect.gen(function* () {
          const owners = yield* StreamOwners.Service;

          yield* owners.opened(own, PlaybackSessionId.make("session_test"));
          yield* owners.opened(ended, PlaybackSessionId.make("session_test"));
          yield* owners.closed(ended);
          yield* owners.opened(others, PlaybackSessionId.make("session_other"));

          yield* (yield* ClientDiagnostics.Service).record(
            batch(
              [own, ended, others].map((streamId) => ({
                ageMs: stall.ageMs,
                streamId,
                observation: stall.observation,
              })),
            ),
          );
        }),
      );

      assert.deepStrictEqual(
        logged.map((entry) => [
          entry.annotations["streamId"],
          entry.annotations["claimedStreamId"],
        ]),
        [
          [own, null],
          [ended, null],
          [null, others],
        ],
      );
    }),
  );

  it.live("limits an account across its sessions", () =>
    Effect.gen(function* () {
      const hundred = Array.from({ length: 100 }, () => stall);

      const { result, logged } = yield* recording(
        Effect.gen(function* () {
          const recorder = yield* ClientDiagnostics.Service;

          for (const session of ["one", "one", "two", "two"]) {
            yield* recorder.record(batch(hundred, session));
          }

          return yield* recorder.record(batch(hundred, "three")).pipe(Effect.flip);
        }),
      );

      assert.isTrue(Predicate.isTagged(result, "DiagnosticsRateLimited"));
      assert.strictEqual(logged.length, 400);
    }),
  );

  it.effect("lets four players of one account each report at a session's full rate", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.now());

      const batches = ["tv", "phone", "tablet", "laptop"].map((session) =>
        batch([stall, stall], session),
      );

      const context = yield* Layer.build(Layer.merge(recorderLayer, Logger.layer([])));

      const refused = yield* Effect.gen(function* () {
        const recorder = yield* ClientDiagnostics.Service;
        let count = 0;

        for (let second = 0; second < 600; second += 1) {
          for (const request of batches) {
            const sent = yield* recorder.record(request).pipe(Effect.result);

            if (Result.isFailure(sent)) count += 1;
          }

          yield* TestClock.adjust(Duration.seconds(1));
        }

        return count;
      }).pipe(Effect.provideContext(context));

      assert.strictEqual(refused, 0);
    }).pipe(Effect.scoped),
  );

  it.live("limits each session to its budget, and only that session", () =>
    Effect.gen(function* () {
      const hundred = Array.from({ length: 100 }, () => stall);

      const { result } = yield* recording(
        Effect.gen(function* () {
          const recorder = yield* ClientDiagnostics.Service;

          for (let sent = 0; sent < 3; sent += 1) yield* recorder.record(batch(hundred));

          const refused = yield* recorder.record(batch(hundred)).pipe(Effect.flip);

          yield* recorder.record(batch([stall], "session_other"));

          return refused;
        }),
      );

      assert.isTrue(Predicate.isTagged(result, "DiagnosticsRateLimited"));
    }),
  );
  it.live("keeps the session's first segment loads as startup, and later ones only when slow", () =>
    Effect.gen(function* () {
      const logged = yield* recorded([
        fragment(90, 0),
        fragment(90, 11),
        fragment(90, 12),
        fragment(1500, 5),
        fragment(1500, 40),
        fragment(90),
      ]);

      assert.deepStrictEqual(
        logged.map((entry) => [
          entry.message,
          entry.level,
          entry.annotations["index"],
          entry.annotations["startup"],
        ]),
        [
          [LogEvent.fragmentLoaded, "INFO", 0, true],
          [LogEvent.fragmentLoaded, "INFO", 11, true],
          [LogEvent.fragmentLoaded, "WARN", 5, true],
          [LogEvent.fragmentLoaded, "WARN", 40, false],
        ],
      );

      const timeline = timelineFrom(logged);

      assert.deepStrictEqual(
        timeline.entries.map((entry) => [entry.kind, entry.level]),
        [
          ["slow-fragment", "WARN"],
          ["slow-fragment", "WARN"],
        ],
      );
      assert.strictEqual(timeline.counts.slowFragments, 2);
      assert.isTrue(timeline.missing.some((gap) => gap.includes("3 segment loads during startup")));
    }),
  );

  it.live("admits each startup index once a session, whatever index the player claims", () =>
    Effect.gen(function* () {
      const { logged } = yield* recording(
        Effect.flatMap(ClientDiagnostics.Service, (recorder) =>
          Effect.gen(function* () {
            yield* recorder.record(batch([fragment(90, 0), fragment(90, 0), fragment(90, 0)]));
            yield* recorder.record(
              batch(Array.from({ length: 15 }, (_, index) => fragment(90, index + 1))),
            );
            yield* recorder.record(batch([fragment(90, 0)], "session_other"));
          }),
        ),
      );

      const admitted = (sessionId: string) =>
        logged
          .filter(
            (entry) =>
              entry.annotations["sessionId"] === sessionId && entry.annotations["startup"] === true,
          )
          .map((entry) => entry.annotations["index"]);

      assert.deepStrictEqual(
        admitted("session_test"),
        Array.from({ length: 12 }, (_, index) => index),
      );
      assert.deepStrictEqual(admitted("session_other"), [0]);
    }),
  );

  it.live("logs a recovery as a warning with its action and reason", () =>
    Effect.gen(function* () {
      const logged = yield* recorded([
        {
          ageMs: 0,
          observation: PlayerObservation.cases.Recovery.make({
            action: "renegotiate",
            reason: "token expiring",
          }),
        },
      ]);

      assert.deepStrictEqual(
        logged.map(({ message, level, annotations }) => [
          message,
          level,
          annotations["action"],
          annotations["reason"],
        ]),
        [[LogEvent.recovery, "WARN", "renegotiate", "token expiring"]],
      );
      assert.strictEqual(timelineFrom(logged).counts.recoveries, 1);
      assert.strictEqual(sessionsOf(logged)[0]?.warnings, 1);
    }),
  );

  it.live("logs the attached audio, the startup stages, and drift samples", () =>
    Effect.gen(function* () {
      const logged = yield* recorded([
        {
          ageMs: 0,
          observation: PlayerObservation.cases.Attached.make({
            mode: "remux",
            engine: "hls.js",
            audio: { codec: "eac3", channels: 6 },
          }),
        },
        {
          ageMs: 0,
          observation: PlayerObservation.cases.StartupEnded.make({
            positionSeconds: 0,
            durationMs: 1200,
            endedBy: "playing",
            stages: { negotiatedMs: 400, firstFrameMs: 1900 },
          }),
        },
        {
          ageMs: 0,
          observation: PlayerObservation.cases.DriftSampled.make({
            samples: 6,
            medianMs: -12,
            worstMs: -41,
          }),
        },
      ]);

      assert.deepStrictEqual(
        logged.map((entry) => [entry.message, entry.level]),
        [
          [LogEvent.playerAttached, "INFO"],
          [LogEvent.startupEnded, "INFO"],
          [LogEvent.driftSampled, "INFO"],
        ],
      );
      assert.deepInclude(logged[0]?.annotations, {
        audioCodec: "eac3",
        audioChannels: 6,
        audioLanguage: null,
      });
      assert.deepInclude(logged[1]?.annotations, { negotiatedMs: 400, firstFrameMs: 1900 });
      assert.notProperty(logged[1]?.annotations, "manifestLoadedMs");
      assert.deepInclude(logged[2]?.annotations, { samples: 6, medianMs: -12, worstMs: -41 });
    }),
  );

  it.live(
    "takes a batch from a player before startup stages and drift, and logs it as before",
    () =>
      Effect.gen(function* () {
        const request = yield* Schema.decodeEffect(Schema.toCodecJson(ClientDiagnosticsRequest))({
          token: signTestToken({ fid: "file_1", sid: "session_test" }),
          platform: "web",
          events: [
            { ageMs: 0, observation: { _tag: "Attached", mode: "remux", engine: "hls.js" } },
            {
              ageMs: 0,
              observation: {
                _tag: "StartupEnded",
                positionSeconds: 0,
                durationMs: 300,
                endedBy: "playing",
              },
            },
            {
              ageMs: 0,
              observation: {
                _tag: "FragmentLoaded",
                segment: 0,
                durationMs: 90,
                firstByteMs: 20,
                bytes: 1000,
              },
            },
            {
              ageMs: 0,
              observation: {
                _tag: "FragmentLoaded",
                segment: 1,
                durationMs: 1500,
                firstByteMs: 20,
                bytes: 1000,
              },
            },
            { ageMs: 0, observation: { _tag: "Recovery", action: "renegotiate", reason: "gone" } },
          ],
        });

        const { logged } = yield* recording(
          Effect.flatMap(ClientDiagnostics.Service, (recorder) => recorder.record(request)),
        );

        assert.deepStrictEqual(
          logged.map((entry) => [entry.message, entry.level]),
          [
            [LogEvent.playerAttached, "INFO"],
            [LogEvent.startupEnded, "INFO"],
            [LogEvent.fragmentLoaded, "WARN"],
            [LogEvent.recovery, "WARN"],
          ],
        );

        const added = [
          "audioCodec",
          "deviceModel",
          "negotiatedMs",
          "firstFrameMs",
          "index",
          "worstMs",
        ];

        assert.isTrue(
          logged.every((entry) => added.every((key) => !(key in entry.annotations))),
          JSON.stringify(logged.map((entry) => entry.annotations)),
        );
      }),
  );

  it.live("logs deviceModel on Player.attached and includes it in the timeline summary", () =>
    Effect.gen(function* () {
      const request: ClientDiagnosticsRequest = {
        token: Redacted.make(signTestToken({ fid: "file_1", sid: "session_test" })),
        platform: "tvos",
        events: [
          {
            ageMs: 0,
            observation: PlayerObservation.cases.Attached.make({
              mode: "transcode-nvenc",
              engine: "avplayer",
              audio: { codec: "aac", channels: 2, language: "eng" },
              deviceModel: "AppleTV5,3",
            }),
          },
        ],
      };

      const { logged } = yield* recording(
        Effect.flatMap(ClientDiagnostics.Service, (recorder) => recorder.record(request)),
      );

      assert.strictEqual(logged[0]?.annotations["deviceModel"], "AppleTV5,3");
      const entry = timelineFrom(logged).entries[0];

      assert.strictEqual(
        entry?.summary,
        "Player attached: avplayer on tvos (AppleTV5,3), transcode-nvenc; audio aac 2 ch, eng",
      );
      assert.strictEqual(entry?.details["deviceModel"], "AppleTV5,3");
    }),
  );

  it.live("shows a viewer action before what it caused in the same millisecond", () =>
    Effect.gen(function* () {
      const logged = yield* recorded([
        {
          ageMs: 0,
          observation: PlayerObservation.cases.BufferingStarted.make({ positionSeconds: 60 }),
        },
        {
          ageMs: 0,
          observation: PlayerObservation.cases.ViewerActed.make({
            positionSeconds: 60,
            action: ViewerAction.cases.Seek.make({ toSeconds: 120 }),
          }),
        },
      ]);

      assert.deepStrictEqual(
        timelineFrom(logged).entries.map((entry) => entry.kind),
        ["viewer-acted", "buffering-started"],
      );
    }),
  );

  it.live(
    "logs every viewer action as Player.viewer_acted at INFO with flat fields and timeline text",
    () =>
      Effect.gen(function* () {
        const cases: ReadonlyArray<
          readonly [number, ViewerAction, string, LogRecord["annotations"]]
        > = [
          [723, ViewerAction.cases.Play.make({}), "Played at 12:03", { action: "play" }],
          [
            723,
            ViewerAction.cases.Pause.make({ by: "viewer" }),
            "Paused at 12:03",
            { action: "pause", by: "viewer" },
          ],
          [
            723,
            ViewerAction.cases.Pause.make({ by: "sleep-timer" }),
            "Sleep timer paused playback at 12:03",
            { action: "pause", by: "sleep-timer" },
          ],
          [
            3723,
            ViewerAction.cases.Pause.make({ by: "still-watching" }),
            "Still-watching check paused playback at 1:02:03",
            { action: "pause", by: "still-watching" },
          ],
          [
            723,
            ViewerAction.cases.Seek.make({ toSeconds: 850 }),
            "Went from 12:03 to 14:10",
            { action: "seek", toSeconds: 850 },
          ],
          [
            15,
            ViewerAction.cases.Skip.make({ segment: "intro", toSeconds: 90 }),
            "Skipped the intro to 1:30",
            { action: "skip", segment: "intro", toSeconds: 90 },
          ],
          [
            10,
            ViewerAction.cases.Skip.make({ segment: "recap", toSeconds: 75 }),
            "Skipped the recap to 1:15",
            { action: "skip", segment: "recap", toSeconds: 75 },
          ],
          [
            5,
            ViewerAction.cases.Skip.make({ segment: "preview", toSeconds: 45 }),
            "Skipped the preview to 0:45",
            { action: "skip", segment: "preview", toSeconds: 45 },
          ],
          [
            600,
            ViewerAction.cases.Skip.make({ segment: "commercial", toSeconds: 720 }),
            "Skipped the commercial to 12:00",
            { action: "skip", segment: "commercial", toSeconds: 720 },
          ],
          [
            723,
            ViewerAction.cases.Quality.make({ choice: "480p" }),
            "Chose 480p at 12:03",
            { action: "quality", choice: "480p" },
          ],
          [
            723,
            ViewerAction.cases.Quality.make({ choice: "auto" }),
            "Chose Auto quality at 12:03",
            { action: "quality", choice: "auto" },
          ],
          [
            723,
            ViewerAction.cases.Quality.make({ choice: "original" }),
            "Chose Original quality at 12:03",
            { action: "quality", choice: "original" },
          ],
          [
            723,
            ViewerAction.cases.Speed.make({ rate: 1.5 }),
            "Set speed to 1.5x at 12:03",
            { action: "speed", rate: 1.5 },
          ],
          [
            723,
            ViewerAction.cases.AudioTrack.make({ streamIndex: 2, language: "jpn" }),
            "Switched audio to stream #2 (jpn) at 12:03",
            { action: "audio", streamIndex: 2, language: "jpn" },
          ],
          [
            723,
            ViewerAction.cases.AudioTrack.make({ streamIndex: 1 }),
            "Switched audio to stream #1 at 12:03",
            { action: "audio", streamIndex: 1 },
          ],
          [
            723,
            ViewerAction.cases.Subtitles.make({ track: null }),
            "Turned subtitles off at 12:03",
            { action: "subtitles", subtitleSource: null },
          ],
          [
            723,
            ViewerAction.cases.Subtitles.make({
              track: { source: "embedded", streamIndex: 4, language: "eng" },
            }),
            "Chose subtitles stream #4 (eng) at 12:03",
            { action: "subtitles", subtitleSource: "embedded", streamIndex: 4, language: "eng" },
          ],
          [
            723,
            ViewerAction.cases.Subtitles.make({ track: { source: "embedded", streamIndex: 5 } }),
            "Chose subtitles stream #5 at 12:03",
            { action: "subtitles", subtitleSource: "embedded", streamIndex: 5 },
          ],
          [
            723,
            ViewerAction.cases.Subtitles.make({ track: { source: "sidecar", language: "spa" } }),
            "Chose external subtitles (spa) at 12:03",
            { action: "subtitles", subtitleSource: "sidecar", language: "spa" },
          ],
          [
            723,
            ViewerAction.cases.Subtitles.make({ track: { source: "sidecar" } }),
            "Chose external subtitles at 12:03",
            { action: "subtitles", subtitleSource: "sidecar" },
          ],
          [
            723,
            ViewerAction.cases.SubtitleDelay.make({ delayMs: 500 }),
            "Set subtitle delay to +0.5 s at 12:03",
            { action: "subtitle-delay", delayMs: 500 },
          ],
          [
            723,
            ViewerAction.cases.SubtitleDelay.make({ delayMs: -1250 }),
            "Set subtitle delay to -1.25 s at 12:03",
            { action: "subtitle-delay", delayMs: -1250 },
          ],
          [
            723,
            ViewerAction.cases.SubtitleDelay.make({ delayMs: 0 }),
            "Set subtitle delay to 0 s at 12:03",
            { action: "subtitle-delay", delayMs: 0 },
          ],
          [
            723,
            ViewerAction.cases.SubtitleBurnIn.make({ on: true }),
            "Turned subtitle burn-in on at 12:03",
            { action: "subtitle-burn-in", on: true },
          ],
          [
            723,
            ViewerAction.cases.SubtitleBurnIn.make({ on: false }),
            "Turned subtitle burn-in off at 12:03",
            { action: "subtitle-burn-in", on: false },
          ],
          [
            723,
            ViewerAction.cases.SleepTimer.make({ choice: 30 }),
            "Set sleep timer to 30 minutes at 12:03",
            { action: "sleep-timer", choice: 30 },
          ],
          [
            723,
            ViewerAction.cases.SleepTimer.make({ choice: 1 }),
            "Set sleep timer to 1 minute at 12:03",
            { action: "sleep-timer", choice: 1 },
          ],
          [
            723,
            ViewerAction.cases.SleepTimer.make({ choice: "item-end" }),
            "Set sleep timer to end of episode at 12:03",
            { action: "sleep-timer", choice: "item-end" },
          ],
          [
            723,
            ViewerAction.cases.SleepTimer.make({ choice: "off" }),
            "Turned sleep timer off at 12:03",
            { action: "sleep-timer", choice: "off" },
          ],
          [
            723,
            ViewerAction.cases.Episode.make({ how: "next-button" }),
            "Moved to the next video (next button) at 12:03",
            { action: "episode", how: "next-button" },
          ],
          [
            723,
            ViewerAction.cases.Episode.make({ how: "previous-button" }),
            "Moved to the previous video at 12:03",
            { action: "episode", how: "previous-button" },
          ],
          [
            723,
            ViewerAction.cases.Episode.make({ how: "play-next" }),
            "Moved to the next video (play next) at 12:03",
            { action: "episode", how: "play-next" },
          ],
          [
            723,
            ViewerAction.cases.Episode.make({ how: "countdown" }),
            "Autoplay moved to the next video at 12:03",
            { action: "episode", how: "countdown" },
          ],
          [
            723,
            ViewerAction.cases.Episode.make({ how: "list" }),
            "Chose another episode from the list at 12:03",
            { action: "episode", how: "list" },
          ],
          [
            723,
            ViewerAction.cases.Retry.make({}),
            "Pressed try again at 12:03",
            { action: "retry" },
          ],
          [
            723,
            ViewerAction.cases.Version.make({}),
            "Switched to another version at 12:03",
            { action: "version" },
          ],
          [
            723,
            ViewerAction.cases.LowerQuality.make({}),
            "Pressed try lower quality at 12:03",
            { action: "lower-quality" },
          ],
        ];

        const events: ReadonlyArray<ClientDiagnosticEvent> = cases.map(
          ([positionSeconds, action], index) => ({
            ageMs: (cases.length - index) * 100,
            observation: PlayerObservation.cases.ViewerActed.make({ positionSeconds, action }),
          }),
        );

        const logged = yield* recorded(events);

        assert.strictEqual(logged.length, cases.length);

        for (const [index, [positionSeconds, , , expectedFields]] of cases.entries()) {
          const entry = logged[index];

          assert.strictEqual(entry?.message, "Player.viewer_acted");
          assert.strictEqual(entry?.level, "INFO");
          assert.deepInclude(entry?.annotations ?? {}, { positionSeconds, ...expectedFields });

          for (const value of Object.values(entry?.annotations ?? {})) {
            assert.isFalse(
              Predicate.isObject(value),
              `expected flat fields, got ${JSON.stringify(value)}`,
            );
          }
        }

        const timeline = timelineFrom(logged);

        assert.deepStrictEqual(
          timeline.entries.map((entry) => [entry.kind, entry.source, entry.level, entry.summary]),
          cases.map(([, , summary]) => ["viewer-acted", "player", "INFO", summary]),
        );
      }),
  );
});
