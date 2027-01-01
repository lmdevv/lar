import {
  type ClientCapabilities,
  InsufficientTranscodeSpace,
  type PrepareDownloadResponse,
} from "@lar-media/contracts/media-playback";
import type { MediaFileId } from "@lar-media/contracts/ids";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import { loadTicketKeyRing } from "@lar-media/contracts/ticket";
import type { SessionPrincipal } from "@lar-media/contracts/ticket";
import { TICKET_TEST_KEYS } from "@lar-media/contracts/ticket-vectors";
import { EpochMillis } from "@lar-media/contracts/units";
import { assert, describe, layer } from "@effect/vitest";
import {
  Context,
  Deferred,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Path,
  Predicate,
  Redacted,
  Schedule,
  Stream,
  SubscriptionRef,
} from "effect";

import * as CoreTickets from "../core/core-tickets.ts";
import * as StreamOwners from "../playback/stream-owners.ts";
import * as TranscodeSpace from "../playback/transcode-space.ts";
import { makeFakeCore, stream } from "../testing/fake-core.ts";
import { invocationsOf, writeFakeFfmpeg } from "../testing/fake-ffmpeg.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import * as FixtureWorkspace from "../testing/fixture-workspace.ts";
import * as MediaTestServer from "../testing/media-test-server.ts";
import * as Downloads from "./downloads.ts";

const hasFfmpeg = await ffmpegAvailable();

/** The long film's MP4 waits for a file named `released`, as an encode of hours would run on. */
const longFilm = await writeFakeFfmpeg({
  rules: [{ token: "+faststart", also: "Remux Fixture", runs: "any", untilFile: "released" }],
  logInvocations: true,
});

const LONG = "Remux Fixture";

const SHORT = "Big Buck Fixture";

const HOUR = 60 * 60 * 1000;

const aiko = { userId: "aiko", sessionId: "aikosphone" };

const aikosTablet = { userId: "aiko", sessionId: "aikostablet" };

const ben = { userId: "ben", sessionId: "bensphone" };

const screen = (maxHeight: number): ClientCapabilities => ({
  containers: ["mp4", "mov"],
  videoCodecs: [{ codec: "h264", maxLevel: 52, maxBitDepth: 8 }],
  audioCodecs: [{ codec: "aac" }],
  maxWidth: 1920,
  maxHeight,
  hls: true,
  mse: false,
});

const keyOf = (principal: SessionPrincipal, fileId: string): string =>
  `${principal.userId}.${principal.sessionId}.${fileId}`;

/** What the core knows, and how many subscriptions to `keepsFile` the server holds. */
interface CoreState {
  readonly signedOut: ReadonlySet<string>;
  /** When each sign-in that runs out during a test does so, by its session. */
  readonly endsAt: ReadonlyMap<string, number>;
  readonly kept: ReadonlySet<string>;
}

interface Script {
  /** Whether the core answers `keepsFile`; when not, it says nothing. */
  readonly answersKept: boolean;
  /** Runs before the downloads learn the size of a finished MP4. */
  readonly beforeSized?: Effect.Effect<void>;
  /** Runs before a stopped or finished MP4's space comes free; a moment passes when absent. */
  readonly beforeFreed?: Effect.Effect<void>;
}

/** Downloads over the server's own services, admitted by core tickets over a scripted core. */
const setUp = (core: Script) =>
  Effect.gen(function* () {
    const server = yield* MediaTestServer.Service;
    const { library } = yield* FixtureWorkspace.Service;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const start = Date.now();

    const state = yield* SubscriptionRef.make<CoreState>({
      signedOut: new Set(),
      endsAt: new Map(),
      kept: new Set(),
    });

    const watching = yield* SubscriptionRef.make(0);

    const fake = yield* makeFakeCore([
      stream(serverFunctions.sessionStatus, ({ sessionId }) =>
        SubscriptionRef.changes(state).pipe(
          Stream.map(({ signedOut, endsAt }) =>
            signedOut.has(sessionId)
              ? { state: "ended" as const }
              : {
                  state: "live" as const,
                  endsAt: EpochMillis.make(endsAt.get(sessionId) ?? start + HOUR),
                  guest: false,
                },
          ),
        ),
      ),
      stream(serverFunctions.keepsFile, ({ fileId, ...principal }) =>
        Stream.unwrap(
          Effect.acquireRelease(
            SubscriptionRef.update(watching, (count) => count + 1),
            () => SubscriptionRef.update(watching, (count) => count - 1),
          ).pipe(
            Effect.as(
              core.answersKept
                ? SubscriptionRef.changes(state).pipe(
                    Stream.map(
                      ({ kept, signedOut }) =>
                        !signedOut.has(principal.sessionId) && kept.has(keyOf(principal, fileId)),
                    ),
                  )
                : Stream.never,
            ),
          ),
        ),
      ),
    ]);

    const grants = CoreTickets.layer({
      ticketKeys: Redacted.make(TICKET_TEST_KEYS.k1),
      idle: Duration.seconds(30),
    }).pipe(Layer.provide(StreamOwners.layer), Layer.provide(fake.layer));

    const files = Layer.succeed(FileSystem.FileSystem, {
      ...fs,
      stat: (file) =>
        file.startsWith(path.join(server.transcodeDir, "downloads")) && file.endsWith(".mp4")
          ? Effect.andThen(core.beforeSized ?? Effect.void, fs.stat(file))
          : fs.stat(file),
    });

    let capacity = Number.POSITIVE_INFINITY;
    const reserved = new Map<string, number>();
    const used = () => [...reserved.values()].reduce((total, bytes) => total + bytes, 0);
    let lastChecked = 0;

    // A disk of a size the test sets, where an MP4's space comes free a while after it stops.
    const space = Layer.succeed(TranscodeSpace.Service, {
      check: (bytes) =>
        Effect.suspend(() => {
          lastChecked = used() + bytes;

          return lastChecked > capacity
            ? Effect.fail(
                new InsufficientTranscodeSpace({ freeBytes: capacity, requiredBytes: lastChecked }),
              )
            : Effect.void;
        }),
      reserve: (key, bytes) => Effect.sync(() => reserved.set(key, bytes)),
      release: (key) =>
        (core.beforeFreed ?? Effect.sleep("300 millis")).pipe(
          Effect.andThen(Effect.sync(() => reserved.delete(key))),
        ),
    });

    // Fresh: the test server's environment already holds its own downloads, over its test tokens.
    const downloads = Context.get(
      yield* Layer.build(
        Layer.fresh(Downloads.layer).pipe(
          Layer.provide(grants),
          Layer.provide(Layer.merge(files, space)),
        ),
      ),
      Downloads.Service,
    );

    const loaded = yield* Effect.promise(() => loadTicketKeyRing(TICKET_TEST_KEYS.k1));

    if (!loaded.ok) return yield* Effect.die(new Error("The test keys are unusable"));

    let issuedTickets = 0;

    /** Asks for the download on a ticket of its own, as an app that fetched a new one does. */
    const poll = Effect.fn(function* (
      principal: SessionPrincipal,
      fileId: MediaFileId,
      maxHeight?: number,
    ) {
      issuedTickets += 1;

      const issued = yield* Effect.promise(() =>
        loaded.value.issuePersonal({
          principal,
          resource: { kind: "file", id: fileId },
          purpose: "download",
          now: start - issuedTickets * 1000,
          lifetimeMs: HOUR,
        }),
      );

      if (!issued.ok) return yield* Effect.die(new Error("The test ticket was not issued"));

      return yield* downloads.prepare(
        {
          token: Redacted.make(issued.value.ticket),
          capabilities: screen(maxHeight ?? 120),
          quality: "standard",
        },
        "http://media.test",
      );
    });

    const change = (edit: (current: CoreState) => CoreState) => SubscriptionRef.update(state, edit);

    /** The MP4 runs started so far whose arguments name `film`. */
    const runsOf = (film: string) =>
      fs.readFileString(invocationsOf(longFilm)).pipe(
        Effect.orElseSucceed(() => ""),
        Effect.map(
          (text) =>
            text.split("\n").filter((line) => line.includes("+faststart") && line.includes(film))
              .length,
        ),
      );

    const released = path.join(path.dirname(longFilm), "released");

    return {
      poll,
      startsPreparing: (...asked: Parameters<typeof poll>) =>
        Effect.map(poll(...asked), (answer) => {
          assert.isTrue(Predicate.isTagged(answer, "Preparing"));
        }),
      /** Polls until the MP4 is ready, for as long as a few short encodes may take. */
      untilReady: (...asked: Parameters<typeof poll>) =>
        poll(...asked).pipe(
          Effect.repeat({
            schedule: Schedule.spaced("200 millis"),
            until: (answer: PrepareDownloadResponse) => Predicate.isTagged(answer, "Ready"),
          }),
          Effect.timeoutOrElse({
            duration: "20 seconds",
            orElse: () => Effect.die(new Error("The download was still waiting after 20 seconds")),
          }),
        ),
      keep: (principal: SessionPrincipal, fileId: string) =>
        change((current) => ({
          ...current,
          kept: new Set(current.kept).add(keyOf(principal, fileId)),
        })),
      remove: (principal: SessionPrincipal, fileId: string) =>
        change((current) => ({
          ...current,
          kept: new Set([...current.kept].filter((key) => key !== keyOf(principal, fileId))),
        })),
      signOut: (principal: SessionPrincipal) =>
        change((current) => ({
          ...current,
          signedOut: new Set(current.signedOut).add(principal.sessionId),
        })),
      /** Leaves the disk just the room the MP4s asked for until now need. */
      fillDisk: Effect.sync(() => {
        capacity = lastChecked;
      }),
      /** Lets a sign-in run out a moment from now, which the core itself never reports. */
      expire: (principal: SessionPrincipal) =>
        change((current) => ({
          ...current,
          endsAt: new Map(current.endsAt).set(principal.sessionId, Date.now() + 200),
        })),
      /** Waits until the server holds `count` subscriptions to what devices keep. */
      untilWatching: (count: number) =>
        SubscriptionRef.changes(watching).pipe(
          Stream.filter((now) => now === count),
          Stream.runHead,
          Effect.timeoutOrElse({
            duration: "10 seconds",
            orElse: () =>
              Effect.flatMap(SubscriptionRef.get(watching), (now) =>
                Effect.die(new Error(`The server holds ${now} watches, not ${count}`)),
              ),
          }),
        ),
      runsOf,
      /** Waits until more than `before` of the long film's runs started, so its encode is under way. */
      untilWriting: (before: number) =>
        runsOf(LONG).pipe(
          Effect.repeat({
            schedule: Schedule.spaced("50 millis"),
            until: (runs: number) => runs > before,
          }),
          Effect.timeoutOrElse({
            duration: "10 seconds",
            orElse: () => Effect.die(new Error("The long film's encode never started")),
          }),
        ),
      /** Lets the long film's encode run on to its end while this test's scope is open. */
      release: Effect.acquireRelease(fs.writeFileString(released, ""), () =>
        fs.remove(released).pipe(Effect.orDie),
      ),
      partsOf: (fileId: string) =>
        fs.readDirectory(path.join(server.transcodeDir, "downloads", fileId)).pipe(
          Effect.orElseSucceed((): ReadonlyArray<string> => []),
          Effect.map((names) => names.filter((name) => !name.endsWith(".mp4"))),
        ),
      /** Waits until `fileId` has `count` whole MP4s on disk. */
      untilWritten: (fileId: string, count: number) =>
        fs.readDirectory(path.join(server.transcodeDir, "downloads", fileId)).pipe(
          Effect.orElseSucceed((): ReadonlyArray<string> => []),
          Effect.map((names) => names.filter((name) => name.endsWith(".mp4")).length),
          Effect.repeat({
            schedule: Schedule.spaced("50 millis"),
            until: (written: number) => written === count,
          }),
          Effect.timeoutOrElse({
            duration: "10 seconds",
            orElse: () => Effect.die(new Error(`The film never had ${count} whole MP4s`)),
          }),
        ),
      long: server.fileId("movies", library.remuxMovie),
      short: server.fileId("movies", library.directMovie),
      messy: server.fileId("movies", library.messyMovie),
    };
  });

describe.skipIf(!hasFfmpeg)("a download nobody waits for any more", () => {
  layer(MediaTestServer.layer({ FFMPEG_PATH: longFilm }, { libraries: ["movies"] }), {
    excludeTestServices: true,
    timeout: "120 seconds",
  })((it) => {
    it.effect(
      "stops its encode once its device removes it, and writes it again when it is added back",
      () =>
        Effect.gen(function* () {
          const on = yield* setUp({ answersKept: true });
          const before = yield* on.runsOf(LONG);

          yield* on.keep(aiko, on.long);
          yield* on.keep(ben, on.short);
          yield* on.startsPreparing(aiko, on.long);
          yield* on.poll(aiko, on.long);
          yield* on.startsPreparing(ben, on.short);
          yield* on.untilWriting(before);

          yield* on.remove(aiko, on.long);
          yield* on.untilReady(ben, on.short);
          assert.deepStrictEqual(yield* on.partsOf(on.long), []);
          yield* on.untilWatching(0);

          yield* on.keep(aiko, on.long);
          yield* on.startsPreparing(aiko, on.long);
          yield* on.release;
          yield* on.untilReady(aiko, on.long);
          yield* on.untilWatching(0);
        }).pipe(Effect.scoped),
      60_000,
    );

    for (const [how, end] of [
      ["ends", "signOut"],
      ["runs out", "expire"],
    ] as const) {
      it.effect(
        `stops its encode once the sign-in that asked for it ${how}`,
        () =>
          Effect.gen(function* () {
            const on = yield* setUp({ answersKept: true });
            const before = yield* on.runsOf(LONG);

            yield* on.keep(aiko, on.long);
            yield* on.keep(ben, on.short);
            yield* on.startsPreparing(aiko, on.long);
            yield* on.startsPreparing(ben, on.short);
            yield* on.untilWriting(before);

            yield* on[end](aiko);
            yield* on.untilReady(ben, on.short);
            assert.deepStrictEqual(yield* on.partsOf(on.long), []);
            yield* on.untilWatching(0);
          }).pipe(Effect.scoped),
        60_000,
      );
    }

    for (const [who, other] of [
      ["another person", ben],
      ["the same person's other device", aikosTablet],
    ] as const) {
      it.effect(
        `goes on with an encode that ${who} still waits for`,
        () =>
          Effect.gen(function* () {
            const on = yield* setUp({ answersKept: true });
            const before = yield* on.runsOf(LONG);

            yield* on.keep(aiko, on.long);
            yield* on.keep(other, on.long);
            yield* on.poll(aiko, on.long);
            yield* on.poll(other, on.long);
            yield* on.untilWatching(2);
            yield* on.untilWriting(before);

            yield* on.remove(aiko, on.long);
            yield* on.untilWatching(1);
            yield* on.release;
            yield* on.untilReady(other, on.long);

            assert.strictEqual((yield* on.runsOf(LONG)) - before, 1);
          }).pipe(Effect.scoped),
        60_000,
      );
    }

    it.effect(
      "goes on with an encode while the core does not say whether its device keeps it",
      () =>
        Effect.gen(function* () {
          const on = yield* setUp({ answersKept: false });
          const before = yield* on.runsOf(LONG);

          yield* on.poll(aiko, on.long);
          yield* on.untilWatching(1);
          yield* on.untilWriting(before);
          yield* on
            .poll(aiko, on.long)
            .pipe(Effect.repeat({ schedule: Schedule.spaced("200 millis"), times: 5 }));
          // Each poll brought a ticket of its own, and all of them are one download.
          yield* on.untilWatching(1);
          yield* on.release;
          yield* on.untilReady(aiko, on.long);

          assert.strictEqual((yield* on.runsOf(LONG)) - before, 1);
          yield* on.untilWatching(0);
        }).pipe(Effect.scoped),
      60_000,
    );

    it.effect(
      "never starts an encode whose device removes it while it waits its turn",
      () =>
        Effect.gen(function* () {
          const on = yield* setUp({ answersKept: true });
          const before = yield* on.runsOf(SHORT);

          yield* on.keep(aiko, on.long);
          yield* on.keep(ben, on.short);
          yield* on.poll(aiko, on.long);
          yield* on.startsPreparing(ben, on.short);

          yield* on.remove(ben, on.short);
          yield* on.untilWatching(1);
          yield* on.release;
          yield* on.untilReady(aiko, on.long);

          // One MP4 is written at a time in the order asked, so this one runs after the removed one.
          yield* on.keep(aiko, on.short);
          yield* on.untilReady(aiko, on.short, 90);

          assert.strictEqual((yield* on.runsOf(SHORT)) - before, 1);
        }).pipe(Effect.scoped),
      60_000,
    );

    it.effect(
      "never starts an encode once its download gets the original file instead",
      () =>
        Effect.gen(function* () {
          const on = yield* setUp({ answersKept: true });
          const before = yield* on.runsOf(SHORT);

          yield* on.keep(ben, on.long);
          yield* on.keep(aiko, on.short);
          yield* on.poll(ben, on.long);
          yield* on.startsPreparing(aiko, on.short, 90);
          yield* on.untilWatching(2);

          assert.propertyVal(yield* on.poll(aiko, on.short, 1080), "mode", "direct");
          yield* on.untilWatching(1);
          yield* on.release;
          yield* on.untilReady(ben, on.long);

          assert.strictEqual(yield* on.runsOf(SHORT), before);
        }).pipe(Effect.scoped),
      60_000,
    );

    it.effect(
      "leaves no MP4 behind when its device removes it just as its encode ends",
      () =>
        Effect.gen(function* () {
          const on = yield* setUp({ answersKept: true, beforeSized: Effect.never });

          yield* on.keep(aiko, on.messy);
          yield* on.startsPreparing(aiko, on.messy);
          yield* on.untilWritten(on.messy, 1);

          yield* on.remove(aiko, on.messy);
          yield* on.untilWritten(on.messy, 0);
        }).pipe(Effect.scoped),
      60_000,
    );

    it.effect(
      "writes a film again on a disk with room for one, while its removed MP4 is still stopping",
      () =>
        Effect.gen(function* () {
          const on = yield* setUp({ answersKept: true });
          const before = yield* on.runsOf(LONG);

          yield* on.keep(aiko, on.long);
          yield* on.startsPreparing(aiko, on.long);
          yield* on.fillDisk;
          yield* on.untilWriting(before);

          yield* on.remove(aiko, on.long);
          yield* on.untilWatching(0);
          yield* on.keep(aiko, on.long);
          yield* on.startsPreparing(aiko, on.long);
          yield* on.release;
          yield* on.untilReady(aiko, on.long);
        }).pipe(Effect.scoped),
      60_000,
    );

    it.effect(
      "refuses a download for want of space while a removed MP4 never stops",
      () =>
        Effect.gen(function* () {
          const freed = yield* Deferred.make<void>();

          const on = yield* setUp({ answersKept: true, beforeFreed: Deferred.await(freed) });

          yield* Effect.addFinalizer(() => Deferred.succeed(freed, undefined));
          const before = yield* on.runsOf(LONG);

          yield* on.keep(aiko, on.long);
          yield* on.keep(ben, on.long);
          yield* on.startsPreparing(aiko, on.long);
          yield* on.fillDisk;
          yield* on.untilWriting(before);
          yield* on.remove(aiko, on.long);
          yield* on.untilWatching(0);

          const refused = yield* on.poll(ben, on.long).pipe(
            Effect.flip,
            Effect.timeoutOrElse({
              duration: "10 seconds",
              orElse: () => Effect.die(new Error("The download was never answered")),
            }),
          );

          assert.instanceOf(refused, InsufficientTranscodeSpace);
        }).pipe(Effect.scoped),
      60_000,
    );

    it.effect(
      "changes the size of a queued download on a disk with room for one of the two",
      () =>
        Effect.gen(function* () {
          const on = yield* setUp({ answersKept: true });
          const before = yield* on.runsOf(LONG);

          yield* on.keep(ben, on.long);
          yield* on.keep(aiko, on.messy);
          yield* on.startsPreparing(ben, on.long);
          yield* on.untilWriting(before);
          yield* on.startsPreparing(aiko, on.messy, 120);
          yield* on.fillDisk;

          yield* on.startsPreparing(aiko, on.messy, 90);
          yield* on.release;
          yield* on.untilReady(aiko, on.messy, 90);
        }).pipe(Effect.scoped),
      60_000,
    );
  });
});
