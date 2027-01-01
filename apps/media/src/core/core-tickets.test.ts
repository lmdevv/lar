import {
  PlaybackSessionEnded,
  PlaybackTokenInvalid,
  StreamId,
} from "@lar-media/contracts/media-playback";
import { isReceiverCredential } from "@lar-media/contracts/cast";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import type { SessionStatus } from "@lar-media/contracts/server-functions";
import { artworkTicketId, loadTicketKeyRing } from "@lar-media/contracts/ticket";
import { EpochMillis } from "@lar-media/contracts/units";
import type { TicketPurpose } from "@lar-media/contracts/ticket";
import { TICKET_TEST_KEYS } from "@lar-media/contracts/ticket-vectors";
import { assert, describe, it } from "@effect/vitest";
import {
  Context,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Redacted,
  Stream,
  SubscriptionRef,
} from "effect";
import { TestClock } from "effect/testing";

import * as ArtworkGate from "../artwork/artwork-gate.ts";
import * as PlaybackToken from "../playback/playback-grants.ts";
import * as SessionReports from "../playback/session-reports.ts";
import { SessionReport } from "../playback/stream-liveness.ts";
import * as StreamOwners from "../playback/stream-owners.ts";
import { makeFakeCore, stream } from "../testing/fake-core.ts";
import type { FakeCore } from "../testing/fake-core.ts";
import * as CoreTickets from "./core-tickets.ts";

const HOUR = 60 * 60 * 1000;

const principal = { userId: "user1", sessionId: "session1" };

const STREAM = StreamId.make("aaaaaaaaaaaaaaaaaaaaaa");

const ring = () =>
  Effect.promise(async () => {
    const loaded = await loadTicketKeyRing(TICKET_TEST_KEYS.k1);

    if (!loaded.ok) throw new Error("The test keys are unusable");

    return loaded.value;
  });

const issue = (purpose: TicketPurpose, now: number, fileId = "file1") =>
  Effect.flatMap(ring(), (keys) =>
    Effect.promise(async () => {
      const issued = await keys.issuePersonal({
        principal,
        resource: { kind: "file", id: fileId },
        purpose,
        now,
        lifetimeMs: HOUR,
      });

      if (!issued.ok) throw new Error("The test ticket was not issued");

      return Redacted.make(issued.value.ticket);
    }),
  );

const buildOver = (fake: FakeCore) =>
  Layer.build(
    CoreTickets.layer({
      ticketKeys: Redacted.make(TICKET_TEST_KEYS.k1),
      idle: Duration.seconds(30),
    }).pipe(Layer.provideMerge(StreamOwners.layer), Layer.provide(fake.layer)),
  );

/** The adapter over a fake core whose session status the test sets. */
const setUp = (initial: SessionStatus) =>
  Effect.gen(function* () {
    const status = yield* SubscriptionRef.make(initial);

    const fake = yield* makeFakeCore([
      stream(serverFunctions.sessionStatus, () => SubscriptionRef.changes(status)),
    ]);

    const context = yield* buildOver(fake);

    return {
      status,
      tokens: Context.get(context, PlaybackToken.Service),
      reports: Context.get(context, SessionReports.Service),
      owners: Context.get(context, StreamOwners.Service),
      gate: Context.get(context, ArtworkGate.Service),
    };
  });

const live = (guest = false): SessionStatus => ({
  state: "live",
  endsAt: EpochMillis.make(30 * 24 * HOUR),
  guest,
});

describe("CoreTickets", () => {
  it.effect("admits a play ticket as the household's stream of one playback", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(HOUR);
      const { tokens } = yield* setUp(live());
      const ticket = yield* issue("play", HOUR);

      const grant = yield* tokens.verify(ticket, PlaybackToken.PLAY);

      assert.strictEqual(String(grant.userId), "user1");
      assert.strictEqual(String(grant.fileId), "file1");
      assert.strictEqual(grant.audience, "household");
      assert.strictEqual(grant.purpose, "play");
      assert.match(String(grant.sessionId), /^t[0-9a-f]{32}$/u);
      assert.strictEqual(grant.expiresAt, 30 * 24 * HOUR);
      assert.strictEqual(tokens.param, "ticket");
      assert.notInclude(String(grant.sessionId), Redacted.value(ticket));

      yield* TestClock.adjust("1 second");
      const again = yield* tokens.verify(yield* issue("play", HOUR + 1000), PlaybackToken.PLAY);

      assert.notStrictEqual(again.sessionId, grant.sessionId);
    }).pipe(Effect.scoped),
  );

  it.effect("gives a guest's stream the guest audience", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(HOUR);
      const { tokens } = yield* setUp(live(true));

      const grant = yield* tokens.verify(yield* issue("play", HOUR), PlaybackToken.PLAY);

      assert.strictEqual(grant.audience, "guest");
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a ticket whose session ended, and one for another purpose", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(HOUR);
      const ended = yield* setUp({ state: "ended" });

      const refused = yield* Effect.flip(
        ended.tokens.verify(yield* issue("play", HOUR), PlaybackToken.PLAY),
      );

      assert.instanceOf(refused, PlaybackSessionEnded);

      const { tokens } = yield* setUp(live());

      const download = yield* Effect.flip(
        tokens.verify(yield* issue("download", HOUR), PlaybackToken.PLAY),
      );

      assert.instanceOf(download, PlaybackTokenInvalid);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses a ticket after five seconds without the core's word on its session, and admits it once that comes",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(HOUR);
        const status = yield* SubscriptionRef.make(Option.none<SessionStatus>());
        const asked = yield* Deferred.make<void>();

        const fake = yield* makeFakeCore([
          stream(serverFunctions.sessionStatus, () =>
            Stream.fromEffect(Deferred.succeed(asked, undefined)).pipe(
              Stream.flatMap(() => SubscriptionRef.changes(status)),
              Stream.filter(Option.isSome),
              Stream.map((known) => known.value),
            ),
          ),
        ]);

        const tokens = Context.get(yield* buildOver(fake), PlaybackToken.Service);
        const ticket = yield* issue("play", HOUR);

        const waiting = yield* tokens
          .verify(ticket, PlaybackToken.PLAY)
          .pipe(Effect.flip, Effect.forkScoped);

        yield* Deferred.await(asked);
        yield* TestClock.adjust("4 seconds");
        assert.isUndefined(waiting.pollUnsafe(), "still waiting for the answer");
        yield* TestClock.adjust("1 second");

        assert.instanceOf(yield* Fiber.join(waiting), PlaybackTokenInvalid);

        yield* SubscriptionRef.set(status, Option.some(live()));

        assert.strictEqual(
          (yield* tokens.verify(ticket, PlaybackToken.PLAY)).audience,
          "household",
        );
      }).pipe(Effect.scoped),
  );

  it.effect("names one download for a sign-in and a file, whichever ticket a request brings", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(HOUR);
      const { tokens } = yield* setUp(live());

      const downloadOf = (now: number, fileId: string) =>
        Effect.flatMap(issue("download", now, fileId), (ticket) =>
          Effect.map(tokens.verify(ticket, PlaybackToken.DOWNLOAD), (grant) => grant.sessionId),
        );

      const first = yield* downloadOf(HOUR, "file1");

      assert.match(String(first), /^d[0-9a-f]{32}$/u);
      assert.strictEqual(yield* downloadOf(HOUR - 1000, "file1"), first);
      assert.notStrictEqual(yield* downloadOf(HOUR, "file2"), first);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "continues a running stream past its ticket's expiry on that ticket alone, not another's",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(HOUR);
        const { tokens, owners } = yield* setUp(live());
        const ticket = yield* issue("play", HOUR);
        const grant = yield* tokens.verify(ticket, PlaybackToken.PLAY);

        yield* owners.opened(STREAM, grant.sessionId);
        yield* TestClock.setTime(3 * HOUR);

        const expired = yield* Effect.flip(tokens.verify(ticket, PlaybackToken.PLAY));

        assert.instanceOf(expired, PlaybackTokenInvalid);

        const continued = yield* tokens.verify(ticket, PlaybackToken.PLAY, STREAM);

        assert.strictEqual(continued.sessionId, grant.sessionId);

        const other = yield* issue("play", 3 * HOUR);
        const foreign = yield* Effect.flip(tokens.verify(other, PlaybackToken.PLAY, STREAM));

        assert.instanceOf(foreign, PlaybackTokenInvalid);

        const download = yield* issue("download", 3 * HOUR);
        const downloading = yield* Effect.flip(tokens.verify(download, PlaybackToken.PLAY, STREAM));

        assert.instanceOf(downloading, PlaybackTokenInvalid);

        yield* owners.closed(STREAM);

        const closed = yield* Effect.flip(tokens.verify(ticket, PlaybackToken.PLAY, STREAM));

        assert.instanceOf(closed, PlaybackTokenInvalid);
      }).pipe(Effect.scoped),
  );

  it.effect("keeps direct play reading past its ticket's expiry only while it keeps reading", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(HOUR);
      const { tokens } = yield* setUp(live());
      const ticket = yield* issue("play", HOUR);

      yield* tokens.verify(ticket, PlaybackToken.PLAY_OR_DOWNLOAD, PlaybackToken.READ);
      yield* TestClock.setTime(2 * HOUR - 10_000);
      yield* tokens.verify(ticket, PlaybackToken.PLAY_OR_DOWNLOAD, PlaybackToken.READ);
      yield* TestClock.setTime(2 * HOUR + 10_000);

      const reading = yield* tokens.verify(
        ticket,
        PlaybackToken.PLAY_OR_DOWNLOAD,
        PlaybackToken.READ,
      );

      assert.strictEqual(reading.purpose, "play");

      const restart = yield* Effect.flip(tokens.verify(ticket, PlaybackToken.PLAY));

      assert.instanceOf(restart, PlaybackTokenInvalid);

      yield* TestClock.adjust("1 minute");

      const idle = yield* Effect.flip(
        tokens.verify(ticket, PlaybackToken.PLAY_OR_DOWNLOAD, PlaybackToken.READ),
      );

      assert.instanceOf(idle, PlaybackTokenInvalid);
    }).pipe(Effect.scoped),
  );

  it.effect("lets a running stream's thumbnails and subtitles read past the ticket's expiry", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(HOUR);
      const { tokens, owners } = yield* setUp(live());
      const ticket = yield* issue("play", HOUR);
      const grant = yield* tokens.verify(ticket, PlaybackToken.PLAY);

      yield* owners.opened(STREAM, grant.sessionId);
      yield* TestClock.setTime(4 * HOUR);

      const thumbnails = yield* tokens.verify(ticket, PlaybackToken.PLAY, PlaybackToken.READ);

      assert.strictEqual(thumbnails.sessionId, grant.sessionId);

      yield* owners.closed(STREAM);
      yield* TestClock.adjust("1 minute");

      const after = yield* Effect.flip(
        tokens.verify(ticket, PlaybackToken.PLAY, PlaybackToken.READ),
      );

      assert.instanceOf(after, PlaybackTokenInvalid);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a running stream's ticket once its session ends", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(HOUR);
      const { tokens, owners, status } = yield* setUp(live());
      const ticket = yield* issue("play", HOUR);
      const grant = yield* tokens.verify(ticket, PlaybackToken.PLAY);

      yield* owners.opened(STREAM, grant.sessionId);
      yield* SubscriptionRef.set(status, { state: "ended" });

      const refused = yield* Effect.flip(tokens.verify(ticket, PlaybackToken.PLAY, STREAM));

      assert.instanceOf(refused, PlaybackSessionEnded);
    }).pipe(Effect.scoped),
  );

  it.effect("reports a stream's session ended when it ends, or when it reaches its expiry", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(HOUR);
      const { tokens, reports, status } = yield* setUp(live());
      const signedOut = yield* tokens.verify(yield* issue("play", HOUR), PlaybackToken.PLAY);

      const ended = yield* reports
        .follow(signedOut.sessionId)
        .pipe(Stream.runHead, Effect.forkScoped);

      yield* SubscriptionRef.set(status, { state: "ended" });
      assert.deepStrictEqual(
        Option.map(yield* Fiber.join(ended), SessionReport.$is("Ended")),
        Option.some(true),
      );

      yield* SubscriptionRef.set(status, {
        state: "live",
        endsAt: EpochMillis.make(2 * HOUR),
        guest: false,
      });
      const expiring = yield* tokens.verify(yield* issue("play", HOUR), PlaybackToken.PLAY);

      const lapsed = yield* reports
        .follow(expiring.sessionId)
        .pipe(Stream.runHead, Effect.forkScoped);

      yield* TestClock.setTime(2 * HOUR);
      assert.isTrue(Option.isSome(yield* Fiber.join(lapsed)));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "lends a receiver credential that holds no ticket and plays its cast's stream past the ticket's expiry",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(HOUR);
        const { tokens, owners } = yield* setUp(live());
        const ticket = yield* issue("play", HOUR);
        const credential = yield* tokens.lend(ticket);
        const text = Redacted.value(credential);

        assert.isTrue(isReceiverCredential(text));
        assert.notInclude(text, Redacted.value(ticket));
        assert.notInclude(text, "user1");

        const started = yield* tokens.verify(ticket, PlaybackToken.PLAY);

        yield* owners.opened(STREAM, started.sessionId);
        // Past the ticket's hour and the 6 hours any personal ticket may start a stream for (D46).
        yield* TestClock.setTime(7 * HOUR);

        const playlist = yield* tokens.verify(credential, PlaybackToken.PLAY, STREAM);

        const subtitles = yield* tokens.verify(
          credential,
          PlaybackToken.PLAY_OR_DOWNLOAD,
          PlaybackToken.READ,
        );

        assert.strictEqual(playlist.sessionId, started.sessionId);
        assert.strictEqual(subtitles.purpose, "play");
        assert.strictEqual(String(playlist.fileId), "file1");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses a receiver credential that would start, download, or reach another stream",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(HOUR);
        const { tokens, owners } = yield* setUp(live());
        const credential = yield* tokens.lend(yield* issue("play", HOUR));
        const other = yield* tokens.verify(yield* issue("play", HOUR, "file2"), PlaybackToken.PLAY);

        yield* owners.opened(STREAM, other.sessionId);

        const start = yield* Effect.flip(tokens.verify(credential, PlaybackToken.PLAY));

        const download = yield* Effect.flip(
          tokens.verify(credential, PlaybackToken.DOWNLOAD, PlaybackToken.READ),
        );

        const foreign = yield* Effect.flip(tokens.verify(credential, PlaybackToken.PLAY, STREAM));
        const lending = yield* Effect.flip(tokens.lend(credential));
        const downloadTicket = yield* Effect.flip(tokens.lend(yield* issue("download", HOUR)));

        for (const refused of [start, download, foreign]) {
          assert.instanceOf(refused, PlaybackTokenInvalid);
        }

        assert.instanceOf(lending.error, PlaybackTokenInvalid);
        assert.instanceOf(downloadTicket.error, PlaybackTokenInvalid);
      }).pipe(Effect.scoped),
  );

  it.effect("ends a receiver credential with its session, and lending again replaces it", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(HOUR);
      const { tokens, status } = yield* setUp(live());
      const ticket = yield* issue("play", HOUR);
      const first = yield* tokens.lend(ticket);
      const second = yield* tokens.lend(ticket);

      const replaced = yield* Effect.flip(
        tokens.verify(first, PlaybackToken.PLAY, PlaybackToken.READ),
      );

      assert.instanceOf(replaced, PlaybackTokenInvalid);
      yield* tokens.verify(second, PlaybackToken.PLAY, PlaybackToken.READ);

      yield* SubscriptionRef.set(status, { state: "ended" });

      const signedOut = yield* Effect.flip(
        tokens.verify(second, PlaybackToken.PLAY, PlaybackToken.READ),
      );

      assert.instanceOf(signedOut, PlaybackSessionEnded);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "forgets a receiver credential once its playback went idle after the ticket expired",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(HOUR);
        const { tokens } = yield* setUp(live());
        const credential = yield* tokens.lend(yield* issue("play", HOUR));

        yield* TestClock.setTime(2 * HOUR - 10_000);
        yield* tokens.verify(credential, PlaybackToken.PLAY, PlaybackToken.READ);
        yield* TestClock.setTime(2 * HOUR + 10_000);
        yield* tokens.verify(credential, PlaybackToken.PLAY, PlaybackToken.READ);
        // The sweep runs every minute; the playback is idle for more than 30 seconds by then.
        yield* TestClock.adjust("2 minutes");

        const forgotten = yield* Effect.flip(
          tokens.verify(credential, PlaybackToken.PLAY, PlaybackToken.READ),
        );

        assert.instanceOf(forgotten, PlaybackTokenInvalid);
      }).pipe(Effect.scoped),
  );

  it.effect("admits shareable artwork tickets for the key's ticket id only", () =>
    Effect.gen(function* () {
      const now = 3 * 7 * 24 * HOUR;

      yield* TestClock.setTime(now);
      const { gate } = yield* setUp(live());
      const keys = yield* ring();
      const id = yield* Effect.promise(() => artworkTicketId("a1.poster"));

      const issued = yield* Effect.promise(() =>
        keys.issueShareable({ resource: { kind: "artwork", id }, now }),
      );

      assert.isTrue(yield* gate.admits(issued.ticket, "a1.poster"));
      assert.isFalse(yield* gate.admits(issued.ticket, "a1.backdrop"));
      assert.isFalse(yield* gate.admits("t1.nonsense", "a1.poster"));
    }).pipe(Effect.scoped),
  );
});
