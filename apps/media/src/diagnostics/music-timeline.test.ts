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

/**
 * The music stream route, the player event recorder, and the diagnostics routes over one real
 * ticket verifier, logging as the media service does: each line redacted into the retained log.
 */
const stackLayer = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "media-music-timeline-" });
    const library = join(directory, "library");
    const song = join(library, "Album", "01 Song.flac");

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
      Layer.provide(testConfigLayer({ DATA_DIR: join(directory, "data"), LIBRARY_ROOTS: library })),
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
          "player events-dropped",
        ]);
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
});
