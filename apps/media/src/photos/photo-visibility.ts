/**
 * Asks the core whether a person may load a photo's file now, before each answer that holds any of
 * it (ADR 0032). A page of photos asks for all its pictures at once, so the questions one session
 * asks within a few milliseconds, or while the core is busy with its earlier ones, go as one query.
 * Each session has queries of its own, so none waits for another's.
 */
import type { PhotoFile } from "@lar-media/contracts/photo-seal";
import type { VisiblePhoto } from "@lar-media/contracts/models/photos";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import type { SessionPrincipal } from "@lar-media/contracts/ticket";
import type { Platform } from "@lar-media/sdk/effect";
import {
  type Cause,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Queue,
  RcMap,
  Semaphore,
} from "effect";

import * as CoreSession from "../core/core-session.ts";

/** How long the first question waits for others to join it. */
const JOIN_WINDOW = Duration.millis(3);

/** How many queries a session has at once. Its other questions join until one is done. */
const QUERIES_MAX = 2;

/** The most files the core decides in one query (`photos/images:visible`). */
const ASKED_MAX = 100;

/** How long the core may take to answer a query, which takes it milliseconds. */
const ANSWER_WAIT = Duration.seconds(5);

/** Why there is no answer: the core could not be asked, or took too long. */
type Unanswered = Platform.PlatformError | Cause.TimeoutError;

/** A photo's file as an address asks for it: `albumId` is the album they see it in, if they name one. */
export interface AskedFile extends PhotoFile {
  readonly albumId: string | null;
}

/** Whether a person may load photos' files. */
export interface Interface {
  /** Where to find a file `principal` may load now, or null when they may not or it is not there. */
  readonly find: (
    principal: SessionPrincipal,
    file: AskedFile,
  ) => Effect.Effect<VisiblePhoto | null, Unanswered>;
}

/** Whether a person may load photos' files. */
export class Service extends Context.Service<Service, Interface>()(
  "@lar-media/server/PhotoVisibility",
) {}

/** One file someone waits to hear of. Its answer is interrupted when they stop waiting. */
interface Question {
  readonly file: AskedFile;
  readonly answer: Deferred.Deferred<VisiblePhoto | null, Unanswered>;
}

const make = Effect.gen(function* () {
  const session = yield* CoreSession.Service;

  /** Asks the core one query, which stops once nobody waits for any of it. */
  const ask = Effect.fnUntraced(function* (
    { userId, sessionId }: SessionPrincipal,
    questions: ReadonlyArray<Question>,
  ) {
    yield* Effect.logDebug("PhotoVisibility.asked").pipe(
      Effect.annotateLogs({ files: questions.length }),
    );

    const answers = yield* session
      .call(serverFunctions.photosVisible, {
        userId,
        sessionId,
        files: questions.map(({ file }) => file),
      })
      .pipe(
        Effect.timeout(ANSWER_WAIT),
        // A span keeps what a call failed with, which can quote the names in the core's answer.
        Effect.withTracerEnabled(false),
        Effect.raceFirst(
          Effect.forEach(questions, ({ answer }) => Effect.exit(Deferred.await(answer)), {
            discard: true,
          }).pipe(Effect.as([])),
        ),
        Effect.exit,
      );

    yield* Effect.forEach(
      questions,
      ({ answer }, index) =>
        Deferred.done(
          answer,
          Exit.map(answers, (all) => all[index] ?? null),
        ),
      { discard: true },
    );
  });

  // A session's questions, and the fibers that ask them, last while anyone waits for one.
  const askers = yield* RcMap.make({
    lookup: (principal: SessionPrincipal) =>
      Effect.gen(function* () {
        const questions = yield* Queue.unbounded<Question>();
        const joining = yield* Semaphore.make(1);

        const joined = Queue.peek(questions).pipe(
          Effect.andThen(Effect.sleep(JOIN_WINDOW)),
          Effect.andThen(Queue.takeBetween(questions, 1, ASKED_MAX)),
          Effect.map((found) => found.filter(({ answer }) => !Deferred.isDoneUnsafe(answer))),
          joining.withPermits(1),
        );

        const asking = joined.pipe(
          Effect.flatMap((found) => (found.length === 0 ? Effect.void : ask(principal, found))),
          Effect.forever,
        );

        yield* Effect.forkScoped(
          Effect.replicateEffect(asking, QUERIES_MAX, { concurrency: "unbounded" }),
        );

        return questions;
      }),
  });

  return Service.of({
    find: Effect.fnUntraced(function* (principal, file) {
      const questions = yield* RcMap.get(askers, principal);
      const answer = yield* Deferred.make<VisiblePhoto | null, Unanswered>();

      yield* Queue.offer(questions, { file, answer });

      return yield* Deferred.await(answer).pipe(
        Effect.onInterrupt(() => Deferred.interrupt(answer)),
      );
    }, Effect.scoped),
  });
});

/** Asks the core through the server's own session. */
export const layer: Layer.Layer<Service, never, CoreSession.Service> = Layer.effect(Service, make);
