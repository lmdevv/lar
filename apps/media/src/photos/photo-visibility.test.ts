import { PhotoId } from "@lar-media/contracts/ids";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import type { VisiblePhoto } from "@lar-media/contracts/models/photos";
import type { SessionPrincipal } from "@lar-media/contracts/ticket";
import { Bytes, EpochMillis } from "@lar-media/contracts/units";
import { TransportError } from "@lar-media/sdk/effect";
import { assert, describe, it } from "@effect/vitest";
import { Context, Effect, Exit, Fiber, Latch, Layer } from "effect";
import { TestClock } from "effect/testing";

import { makeFakeCore, reply } from "../testing/fake-core.ts";
import * as PhotoVisibility from "./photo-visibility.ts";

const ana: SessionPrincipal = { userId: "user1", sessionId: "session1" };

const ben: SessionPrincipal = { userId: "user2", sessionId: "session2" };

const fileAt = (n: number) => ({
  photoId: `photo${String(n)}`,
  version: "batch-0001",
  rendition: "thumb" as const,
  albumId: null,
});

/** What the core says of a photo, no two alike. */
const seen = (photoId: string): VisiblePhoto => ({
  kind: "original",
  photo: {
    photoId: PhotoId.make(photoId),
    name: `${photoId}.jpg`,
    bytes: Bytes.make(1),
    modifiedAt: EpochMillis.make(0),
    source: { kind: "upload", vaultId: "vault1", uploadId: photoId },
  },
});

/** The service over a fake core that shows every photo but `photo7`, once `answers` is open. */
const setUp = Effect.gen(function* () {
  const answers = yield* Latch.make(true);
  const asked: Array<readonly [user: string, files: number]> = [];
  let running = 0;

  const core = yield* makeFakeCore([
    reply(serverFunctions.photosVisible, ({ userId, files }) => {
      asked.push([userId, files.length]);
      running += 1;

      const answer = answers.whenOpen(
        files.some(({ photoId }) => photoId === "broken")
          ? Effect.fail(new TransportError({ operation: "visible", message: "down", cause: null }))
          : Effect.succeed(
              files.map(({ photoId }) => (photoId === "photo7" ? null : seen(photoId))),
            ),
      );

      return answer.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            running -= 1;
          }),
        ),
      );
    }),
  ]);

  const context = yield* Layer.build(PhotoVisibility.layer.pipe(Layer.provide(core.layer)));

  return {
    asked,
    answers,
    /** How many queries the core has yet to answer. */
    running: () => running,
    visibility: Context.get(context, PhotoVisibility.Service),
  };
});

const numbers = (count: number) => Array.from({ length: count }, (_, n) => n);

describe("PhotoVisibility", () => {
  it.effect("asks about a page of 200 in two queries, and answers each its own", () =>
    Effect.gen(function* () {
      const { asked, visibility } = yield* setUp;

      const page = yield* Effect.forkChild(
        Effect.forEach(numbers(200), (n) => visibility.find(ana, fileAt(n)), {
          concurrency: "unbounded",
        }),
      );

      yield* TestClock.adjust("10 millis");

      assert.deepStrictEqual(
        yield* Fiber.join(page),
        numbers(200).map((n) => (n === 7 ? null : seen(`photo${String(n)}`))),
      );
      assert.deepStrictEqual(asked, [
        ["user1", 100],
        ["user1", 100],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("never asks for two sessions in one query, and fails only the query that failed", () =>
    Effect.gen(function* () {
      const { asked, visibility } = yield* setUp;

      const both = yield* Effect.forkChild(
        Effect.all(
          [
            Effect.exit(visibility.find(ana, fileAt(1))),
            Effect.exit(visibility.find(ben, { ...fileAt(1), photoId: "broken" })),
          ],
          { concurrency: "unbounded" },
        ),
      );

      yield* TestClock.adjust("10 millis");

      const [hers, his] = yield* Fiber.join(both);

      assert.isTrue(Exit.isSuccess(hers));
      assert.isTrue(Exit.isFailure(his));
      assert.sameDeepMembers(asked, [
        ["user1", 1],
        ["user2", 1],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("joins what is asked while the core is busy", () =>
    Effect.gen(function* () {
      const { asked, answers, visibility } = yield* setUp;

      answers.closeUnsafe();

      // One question every 5 ms, longer than the first waits for others.
      const spread = yield* Effect.forkChild(
        Effect.forEach(
          numbers(20),
          (n) => visibility.find(ana, fileAt(n)).pipe(Effect.delay(`${n * 5} millis`)),
          { concurrency: "unbounded" },
        ),
      );

      yield* TestClock.adjust("200 millis");
      assert.deepStrictEqual(asked, [
        ["user1", 1],
        ["user1", 1],
      ]);

      answers.openUnsafe();
      yield* TestClock.adjust("10 millis");
      yield* Fiber.join(spread);
      assert.deepStrictEqual(asked.slice(2), [["user1", 18]]);
    }).pipe(Effect.scoped),
  );

  it.effect("lets no session's stuck queries hold up another's, nor its own for good", () =>
    Effect.gen(function* () {
      const { asked, answers, visibility } = yield* setUp;

      answers.closeUnsafe();

      const page = yield* Effect.forkChild(
        Effect.forEach(numbers(200), (n) => Effect.exit(visibility.find(ana, fileAt(n))), {
          concurrency: "unbounded",
        }),
      );

      yield* TestClock.adjust("10 millis");

      const his = yield* Effect.forkChild(visibility.find(ben, fileAt(1)));

      yield* TestClock.adjust("10 millis");
      assert.deepStrictEqual(asked, [
        ["user1", 100],
        ["user1", 100],
        ["user2", 1],
      ]);

      answers.openUnsafe();
      yield* TestClock.adjust("10 millis");
      assert.deepStrictEqual(yield* Fiber.join(his), seen("photo1"));
      yield* Fiber.join(page);

      answers.closeUnsafe();

      const late = yield* Effect.forkChild(Effect.exit(visibility.find(ana, fileAt(1))));

      yield* TestClock.adjust("6 seconds");
      assert.isTrue(Exit.isFailure(yield* Fiber.join(late)));
    }).pipe(Effect.scoped),
  );

  it.effect("stops a query once nobody waits for it, and asks what is left to ask", () =>
    Effect.gen(function* () {
      const { asked, answers, running, visibility } = yield* setUp;

      answers.closeUnsafe();

      const ask = (from: number, count: number) =>
        Effect.forkChild(
          Effect.forEach(
            numbers(count),
            // Each request names its session anew.
            (n) => visibility.find({ ...ana }, fileAt(from + n)),
            { concurrency: "unbounded" },
          ),
        );

      const gone = yield* ask(10, 250);

      yield* TestClock.adjust("10 millis");
      assert.strictEqual(running(), 2);

      const kept = yield* ask(300, 1);

      // It waits with the others before they leave.
      yield* TestClock.adjust("10 millis");

      yield* Fiber.interrupt(gone);
      yield* TestClock.adjust("10 millis");
      assert.strictEqual(running(), 1);
      assert.deepStrictEqual(asked.slice(2), [["user1", 1]]);

      yield* Fiber.interrupt(kept);
      yield* TestClock.adjust("10 millis");
      assert.strictEqual(running(), 0);
    }).pipe(Effect.scoped),
  );
});
