import { createServer } from "node:http";
import { join } from "node:path";

import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { assert, layer } from "@effect/vitest";
import {
  ClientDiagnosticsRequest,
  PlaybackDiagnostics,
  type TimelineEntry,
} from "@lar-media/contracts/diagnostics";
import { Forbidden, Unauthenticated } from "@lar-media/contracts/errors";
import { PlaybackSessionId, UserId } from "@lar-media/contracts/ids";
import { musicStreamPath } from "@lar-media/contracts/music-playback";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import type { SessionStatus } from "@lar-media/contracts/server-functions";
import { loadTicketKeyRing } from "@lar-media/contracts/ticket";
import { TICKET_TEST_KEYS } from "@lar-media/contracts/ticket-vectors";
import { EpochMillis } from "@lar-media/contracts/units";
import {
  Context,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Logger,
  Option,
  Redacted,
  Schema,
  SubscriptionRef,
} from "effect";
import { FetchHttpClient, HttpServer } from "effect/http";

import * as ArtworkStore from "../artwork/artwork-store.ts";
import * as CachePruner from "../cache-pruner.ts";
import * as CoreCallers from "../core/core-callers.ts";
import * as CoreTickets from "../core/core-tickets.ts";
import { serve } from "../http/http-server.ts";
import * as RetainedLogs from "../logging/retained-logs.ts";
import * as MediaTools from "../media/media-tools.ts";
import * as MusicRoutes from "../music/music-routes.ts";
import { writeSong } from "../music/testing/music-fixtures.ts";
import * as TrackSources from "../music/track-sources.ts";
import * as MusicTranscoder from "../music/transcoder.ts";
import { redactedLine } from "../observability.ts";
import * as StreamOwners from "../playback/stream-owners.ts";
import { makeFakeCore, stream } from "../testing/fake-core.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import { testArtworkKeysLayer } from "../testing/test-tokens.ts";
import * as ClientDiagnostics from "./client-events.ts";
import * as DiagnosticsRoutes from "./diagnostics-routes.ts";

const HOUR = 60 * 60 * 1000;

const SONG = "songtrack1";

const SCOPES = ["movies:read", "music:read", "music:play"];

const caller = (id: string, role: "admin" | "member"): CoreCallers.Caller => ({
  userId: UserId.make(id),
  role,
  scopes: role === "admin" ? ["account", "admin", ...SCOPES] : ["account", ...SCOPES],
});

const CALLERS: ReadonlyMap<string, CoreCallers.Caller> = new Map([
  ["admin-token", caller("useradmin", "admin")],
  ["listener-token", caller("usera", "member")],
  ["other-token", caller("userb", "member")],
]);

const authLayer = Layer.succeed(
  CoreCallers.Service,
  CoreCallers.Service.of({
    authorize: (bearer, access) => {
      const found = CALLERS.get(Redacted.value(bearer));

      if (found === undefined) {
        return Effect.fail(new Unauthenticated({ message: "Unknown token" }));
      }

      return CoreCallers.holds(found, access)
        ? Effect.succeed(found)
        : Effect.fail(new Forbidden({ message: `This session lacks the ${access} scope` }));
    },
  }),
);

class Stack extends Context.Service<
  Stack,
  { readonly baseUrl: string; readonly logs: RetainedLogs.Interface; readonly directory: string }
>()("test/MusicTimelineStack") {}

/** The file whose text tells the stand-in ffmpeg how a transcode goes, in `directory`. */
const ffmpegModeOf = (directory: string): string => join(directory, "ffmpeg-mode");

/**
 * An ffmpeg that runs the real one, except for a transcode (output on `pipe:3`) while the mode file
 * says `fail`, which exits before writing anything, or `break`, which writes the stream's first
 * 4 KiB, then exits with status 1, as an encoder that dies mid-song does.
 */
const writeStandInFfmpeg = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = join(directory, "ffmpeg");
    const real = process.env["FFMPEG_PATH"] ?? "ffmpeg";

    yield* fs.writeFileString(
      file,
      `#!/bin/sh
case "$*" in *pipe:3*) ;; *) exec "${real}" "$@" ;; esac
case "$(cat "${ffmpegModeOf(directory)}" 2>/dev/null)" in
  fail) echo "stand-in: refused" >&2; exit 1 ;;
  break)
    "${real}" "$@" 3>&1 1>/dev/null 2>/dev/null | head -c 4096 >&3
    sleep 1
    echo "stand-in: broke off" >&2
    exit 1 ;;
esac
exec "${real}" "$@"
`,
    );
    yield* fs.chmod(file, 0o755);

    return file;
  });

/**
 * The music stream route, the player event recorder, and the diagnostics routes over one real
 * ticket verifier, logging as the media service does: each line redacted into the retained log.
 * Its ffmpeg is the stand-in, which runs the real one until a test sets its mode.
 */
const stackLayer = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "media-music-timeline-" });
    const library = join(directory, "library");
    const song = join(library, "Album", "01 Song.flac");
    const ffmpeg = yield* writeStandInFfmpeg(directory);

    yield* Effect.promise(() => writeSong(song, { seconds: 2 }));

    const logs = yield* RetainedLogs.make({
      directory: join(directory, "logs"),
      retention: { maxAgeMs: Duration.toMillis(Duration.days(14)), maxBytes: 1 << 29 },
    });

    const retained = Logger.make((options) => {
      logs.append(redactedLine.log(options), options.date.getTime());
    });

    const now = Date.now();

    const status = yield* SubscriptionRef.make<SessionStatus>({
      state: "live",
      endsAt: EpochMillis.make(now + HOUR),
      guest: false,
    });

    const fake = yield* makeFakeCore([
      stream(serverFunctions.sessionStatus, () => SubscriptionRef.changes(status)),
    ]);

    const tickets = CoreTickets.layer({
      ticketKeys: Redacted.make(TICKET_TEST_KEYS.k1),
      idle: Duration.seconds(30),
    }).pipe(Layer.provideMerge(StreamOwners.layer), Layer.provide(fake.layer));

    const sources = Layer.succeed(
      TrackSources.Service,
      TrackSources.Service.of({
        resolve: (trackId) =>
          Effect.succeed(
            trackId === SONG
              ? Option.some({
                  trackId,
                  libraryId: "library1",
                  path: song,
                  roots: [library],
                  size: 1,
                  mtimeMs: 1,
                  codec: "flac",
                })
              : Option.none(),
          ),
        forget: () => Effect.void,
      }),
    );

    const routes = serve(Layer.mergeAll(MusicRoutes.layer, DiagnosticsRoutes.layer)).pipe(
      Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0, host: "127.0.0.1" })),
      Layer.provideMerge(ClientDiagnostics.layer.pipe(Layer.provideMerge(tickets))),
      Layer.provide(sources),
      Layer.provide(
        ArtworkStore.layer.pipe(Layer.provide([testArtworkKeysLayer, MediaTools.layer])),
      ),
      Layer.provide(
        MusicTranscoder.layer.pipe(Layer.provide([MediaTools.layer, CachePruner.layer])),
      ),
      Layer.provide(
        testConfigLayer({
          DATA_DIR: join(directory, "data"),
          LIBRARY_ROOTS: library,
          FFMPEG_PATH: ffmpeg,
        }),
      ),
      Layer.provide(Layer.mergeAll(authLayer, Layer.succeed(RetainedLogs.Service, logs))),
      Layer.provideMerge(Logger.layer([retained])),
    );

    const ready = Layer.effect(
      Stack,
      HttpServer.addressFormattedWith((baseUrl) =>
        Effect.succeed(Stack.of({ baseUrl, logs, directory })),
      ),
    );

    return ready.pipe(Layer.provideMerge(routes));
  }),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)));

/** A ticket to play `SONG` for `userId`, as `music.play.start` signs one for `playbackId`. */
const ticketFor = (userId: string, playbackId: string) =>
  Effect.promise(async () => {
    const ring = await loadTicketKeyRing(TICKET_TEST_KEYS.k1);

    if (!ring.ok) throw new Error("The test keys are unusable");

    const issued = await ring.value.issuePersonal({
      principal: { userId, sessionId: `account${userId}` },
      playback: playbackId,
      resource: { kind: "track", id: SONG },
      purpose: "play",
      now: Date.now(),
      lifetimeMs: HOUR,
    });

    if (!issued.ok) throw new Error("The test ticket was not issued");

    return issued.value.ticket;
  });

/** Fetches the song as a player does, to its end, then lets a second pass before its events. */
const playStream = (ticket: string, headers: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    const { baseUrl } = yield* Stack;
    const url = `${baseUrl}${musicStreamPath(SONG)}?ticket=${encodeURIComponent(ticket)}`;

    return yield* Effect.promise(async () => {
      const response = await fetch(url, { headers });
      await response.arrayBuffer();

      return response.status;
    }).pipe(Effect.tap(() => Effect.sleep("1 second")));
  });

/**
 * Requests the song at `profile` with `method` and `query`, reading its body to the end or to
 * where it broke off; answers the status and the body's length, null for a body that broke off.
 */
const requestStream = (
  ticket: string,
  profile: string,
  options: { readonly method?: "GET" | "HEAD"; readonly query?: string } = {},
) =>
  Effect.gen(function* () {
    const { baseUrl } = yield* Stack;
    const url = `${baseUrl}${musicStreamPath(SONG)}?ticket=${encodeURIComponent(ticket)}&p=${profile}${options.query ?? ""}`;

    return yield* Effect.promise(async () => {
      const response = await fetch(url, { method: options.method ?? "GET" });
      const body = await response.arrayBuffer().catch(() => null);

      return { status: response.status, bytes: body?.byteLength ?? null };
    });
  });

/** Sets how the stand-in ffmpeg runs the next transcodes: as usual, `fail`, or `break`. */
const ffmpegMode = (mode: "usual" | "fail" | "break") =>
  Effect.gen(function* () {
    const { directory } = yield* Stack;
    const fs = yield* FileSystem.FileSystem;

    yield* fs.writeFileString(ffmpegModeOf(directory), mode);
  });

const RequestJson = Schema.toCodecJson(ClientDiagnosticsRequest);

const decodeRequest = Schema.decodeSync(RequestJson);

/** Records a player's batch as the diagnostics route receives it: JSON, decoded by the contract. */
const report = (body: (typeof RequestJson)["Encoded"]) =>
  Effect.gen(function* () {
    const diagnostics = yield* ClientDiagnostics.Service;

    yield* diagnostics.record(decodeRequest(body));
  });

const decodeTimeline = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.toCodecJson(PlaybackDiagnostics)),
);

const timelineOf = (token: string, sessionId: string) =>
  Effect.gen(function* () {
    const { baseUrl, logs } = yield* Stack;

    yield* logs.flush;

    return yield* Effect.promise(async () => {
      const response = await fetch(`${baseUrl}/api/diagnostics/playback`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ sessionId }),
      });

      return { status: response.status, body: await response.text() };
    });
  });

const kindsOf = (entries: ReadonlyArray<TimelineEntry>, sessionId: string) =>
  entries.flatMap((entry) =>
    entry.sessionId === sessionId ? [`${entry.source} ${entry.kind}`] : [],
  );

layer(stackLayer, { timeout: 60_000, excludeTestServices: true })("a song's timeline", (it) => {
  it.effect(
    "joins the stream route's lines and the player's events of every playback of one start",
    () =>
      Effect.gen(function* () {
        const { logs, directory } = yield* Stack;
        const first = PlaybackSessionId.make(crypto.randomUUID());
        const renewed = PlaybackSessionId.make(crypto.randomUUID());
        const forged = PlaybackSessionId.make(crypto.randomUUID());
        const firstTicket = yield* ticketFor("usera", first);
        const renewedTicket = yield* ticketFor("usera", renewed);
        const forgedTicket = yield* ticketFor("userb", forged);

        assert.strictEqual(yield* playStream(firstTicket), 200);
        yield* report({
          token: firstTicket,
          platform: "web",
          events: [
            {
              ageMs: 900,
              observation: { _tag: "Attached", mode: "direct", engine: "mse" },
            },
            {
              ageMs: 800,
              observation: {
                _tag: "StartupEnded",
                positionSeconds: 0,
                durationMs: 420,
                endedBy: "playing",
              },
            },
            { ageMs: 600, observation: { _tag: "BufferingStarted", positionSeconds: 1 } },
            {
              ageMs: 400,
              observation: {
                _tag: "BufferingEnded",
                positionSeconds: 1,
                durationMs: 1200,
                endedBy: "playing",
              },
            },
            {
              ageMs: 300,
              observation: {
                _tag: "PlayerError",
                source: "mse",
                kind: "network",
                detail: "MEDIA_ERR_NETWORK",
                fatal: true,
                status: 403,
              },
            },
            {
              ageMs: 200,
              observation: { _tag: "TicketRenewal", trigger: "refused", renewed: true },
            },
          ],
        });

        // The renewed ticket plays the same start from its second, under its own playback id.
        assert.strictEqual(yield* playStream(renewedTicket, { range: "bytes=0-" }), 206);
        yield* report({
          token: renewedTicket,
          platform: "web",
          startId: first,
          events: [
            {
              ageMs: 100,
              observation: { _tag: "Recovery", action: "transcode", reason: "decode" },
            },
            {
              ageMs: 75,
              observation: {
                _tag: "TicketRenewal",
                trigger: "due",
                renewed: false,
                abandoned: true,
              },
            },
            { ageMs: 50, observation: { _tag: "EventsDropped", count: 3 } },
          ],
        });

        // Another account's player cannot claim the start into its timeline.
        assert.strictEqual(yield* playStream(forgedTicket), 200);
        yield* report({
          token: forgedTicket,
          platform: "web",
          startId: first,
          events: [{ ageMs: 10, observation: { _tag: "Unplayable", reason: "failed" } }],
        });

        const read = yield* timelineOf("admin-token", first);

        assert.strictEqual(read.status, 200);
        const timeline = decodeTimeline(read.body);

        assert.strictEqual(timeline.app, "music");
        assert.strictEqual(timeline.platform, "web");
        assert.deepStrictEqual(kindsOf(timeline.entries, first), [
          "server stream-started",
          "player player-attached",
          "player startup",
          "player buffering-started",
          "player buffering-ended",
          "player player-error",
          "player ticket-renewal",
        ]);
        assert.deepStrictEqual(kindsOf(timeline.entries, renewed), [
          "server stream-started",
          "player recovery",
          "player ticket-renewal",
          "player events-dropped",
        ]);

        const abandoned = timeline.entries.filter(
          (entry) => entry.sessionId === renewed && entry.kind === "ticket-renewal",
        );

        assert.deepStrictEqual(
          abandoned.map((entry) => [entry.level, entry.summary]),
          [
            [
              "INFO",
              "Was renewing the stream's ticket (it was near its expiry) when the start ended",
            ],
          ],
        );
        assert.deepStrictEqual(kindsOf(timeline.entries, forged), []);

        const streamed = timeline.entries.find((entry) => entry.kind === "stream-started");
        assert.strictEqual(streamed?.summary, "Stream requested: original");
        assert.isTrue(
          timeline.missing.some((line) => line.includes("left out 3 events")),
          timeline.missing.join("\n"),
        );

        // The start's later playback reads back the same start.
        const fromRenewed = decodeTimeline((yield* timelineOf("admin-token", renewed)).body);
        assert.strictEqual(fromRenewed.sessionId, first);
        assert.deepStrictEqual(
          fromRenewed.entries.map((entry) => entry.sessionId),
          timeline.entries.map((entry) => entry.sessionId),
        );

        // A playback that claims another account's start reads alone.
        const fromForged = decodeTimeline((yield* timelineOf("admin-token", forged)).body);
        assert.strictEqual(fromForged.sessionId, forged);
        assert.deepStrictEqual(kindsOf(fromForged.entries, forged), [
          "server stream-started",
          "player unplayable",
        ]);
        assert.strictEqual(fromForged.entries.length, 2);

        // The listener reads their own start; another member does not.
        assert.strictEqual((yield* timelineOf("listener-token", first)).status, 200);
        assert.strictEqual((yield* timelineOf("other-token", first)).status, 404);

        yield* logs.flush;

        const fs = yield* FileSystem.FileSystem;
        const files = yield* fs.readDirectory(join(directory, "logs"));

        const retainedText = (yield* Effect.forEach(files, (file) =>
          fs.readFileString(join(directory, "logs", file)),
        )).join("");

        assert.isFalse(retainedText.includes(firstTicket));
        assert.isFalse(retainedText.includes("Song.flac"));
      }),
  );
  it.effect("names the profile of a transcode that failed and served the original instead", () =>
    Effect.gen(function* () {
      const playbackId = PlaybackSessionId.make(crypto.randomUUID());
      const ticket = yield* ticketFor("usera", playbackId);

      yield* ffmpegMode("fail");
      const served = yield* requestStream(ticket, "aac-320");
      yield* ffmpegMode("usual");

      assert.strictEqual(served.status, 200);

      const timeline = decodeTimeline((yield* timelineOf("admin-token", playbackId)).body);

      assert.deepStrictEqual(
        timeline.entries.map((entry) => entry.summary),
        ["Stream requested: aac-320", "Transcode to aac-320 failed; served the original instead"],
      );
    }),
  );

  it.effect("shows a stream that broke off mid-song and every answer that failed after it", () =>
    Effect.gen(function* () {
      const playbackId = PlaybackSessionId.make(crypto.randomUUID());
      const ticket = yield* ticketFor("usera", playbackId);

      yield* ffmpegMode("break");
      const live = yield* requestStream(ticket, "fmp4-aac");

      // The stream stopped where the encoder died, at the stand-in's first 4 KiB.
      assert.strictEqual(live.status, 200);
      assert.isAtMost(live.bytes ?? 0, 4096);

      // The player asks for the finished file, as the gapless engine does for exact timing, until
      // the service stops answering that it is preparing it.
      let finished = yield* requestStream(ticket, "fmp4-aac", { method: "HEAD" });

      for (let asked = 1; finished.status === 503 && asked < 30; asked += 1) {
        yield* Effect.sleep("500 millis");
        finished = yield* requestStream(ticket, "fmp4-aac", { method: "HEAD" });
      }

      yield* ffmpegMode("usual");
      assert.strictEqual(finished.status, 502);

      const timeline = decodeTimeline((yield* timelineOf("admin-token", playbackId)).body);

      assert.deepStrictEqual(
        timeline.entries.map((entry) => `${entry.kind}: ${entry.summary}`),
        [
          "stream-started: Stream requested: fmp4-aac",
          "request-failed: Transcode to fmp4-aac failed mid-stream; the stream broke off",
          "request-failed: Transcode to fmp4-aac failed; answered 502",
        ],
      );
      assert.strictEqual(timeline.counts.failedRequests, 2);
    }),
  );
});
