import { createHash } from "node:crypto";

import { PERSONAL_TICKET_MAX_MS, type TicketAdmission } from "@lar-media/contracts/ticket";
import { Cache, Clock, Effect, Exit, Redacted, Schedule, Scope } from "effect";

import * as CoreSession from "../../core/core-session.ts";
import { watch } from "./access.ts";
import type * as Gate from "./gate.ts";
import { RadioError } from "./source.ts";

const PER_USER = 3;

const PER_STATION = 10;

const HLS_IDLE_MS = 60_000;

const HLS_PARALLEL_REQUESTS = 4;

interface Listener {
  readonly userId: string;
  readonly stationId: string;
  readonly metadata: boolean;
  readonly scope: Scope.Closeable;
  requests: number;
  retained: boolean;
}

type Access = Effect.Success<ReturnType<typeof watch>>;

interface Playback {
  readonly listener: Listener;
  readonly admission: TicketAdmission;
  readonly access: Access;
  lastUsed: number;
}

interface Request {
  readonly access: Access;
  readonly retain: (
    ticket: Redacted.Redacted,
    hold: Effect.Effect<void, never, Scope.Scope>,
  ) => Effect.Effect<void>;
}

const keyOf = (ticket: Redacted.Redacted) =>
  createHash("sha256").update(Redacted.value(ticket)).digest("hex");

/** A continuous response owns one slot. HLS requests share it until the player goes idle. */
export interface Interface {
  readonly playing: (ticket: Redacted.Redacted) => Effect.Effect<Playback | undefined, RadioError>;
  readonly join: (
    grant: Gate.Grant,
    stationId: string,
    metadata: boolean,
    playing: Playback | undefined,
  ) => Effect.Effect<Request, RadioError, Scope.Scope>;
}

/** Keep a separate budget for SSE so listening with title updates still uses one audio slot. */
export const make: Effect.Effect<Interface, never, Scope.Scope | CoreSession.Service> = Effect.gen(
  function* () {
    const owner = yield* Effect.scope;
    const core = yield* CoreSession.Service;
    const listeners = new Set<Listener>();
    const hls = new Map<string, Playback>();

    const ended = yield* Cache.make<string, boolean>({
      capacity: 4096,
      timeToLive: PERSONAL_TICKET_MAX_MS,
      lookup: () => Effect.succeed(false),
    });

    const close = Effect.fnUntraced(function* (listener: Listener) {
      listeners.delete(listener);
      yield* Scope.close(listener.scope, Exit.void);
    });

    const removeIdle = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;

      for (const [key, playback] of hls) {
        if (playback.listener.requests === 0 && now - playback.lastUsed >= HLS_IDLE_MS) {
          hls.delete(key);
          yield* close(playback.listener);
        }
      }
    });

    yield* removeIdle.pipe(Effect.repeat(Schedule.spaced("10 seconds")), Effect.forkScoped);

    const join: Interface["join"] = Effect.fnUntraced(
      function* (grant, stationId, metadata, playing) {
        const { userId } = grant.principal;

        if (playing !== undefined) {
          const { listener, access } = playing;

          yield* Effect.acquireRelease(
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;

              if (!listeners.has(listener)) return yield* new RadioError({ reason: "gone" });

              if (listener.requests >= HLS_PARALLEL_REQUESTS)
                return yield* new RadioError({ reason: "capacity" });

              playing.lastUsed = now;
              listener.requests += 1;

              return undefined;
            }),
            () =>
              Effect.sync(() => {
                listener.requests -= 1;
              }),
          );

          // A cached segment can finish before the retained subscription processes a revocation.
          const current = yield* watch(core, grant, stationId);

          if (current.url !== access.url || !listeners.has(listener)) {
            return yield* new RadioError({ reason: "gone" });
          }

          return { access, retain: () => Effect.void };
        }

        const listener = yield* Effect.acquireRelease(
          Scope.fork(owner).pipe(
            Effect.map((scope): Listener => ({
              userId,
              stationId,
              metadata,
              scope,
              requests: 1,
              retained: false,
            })),
          ),
          (slot) =>
            Effect.suspend(() => {
              slot.requests -= 1;

              return slot.retained ? Effect.void : close(slot);
            }),
        );

        const access = yield* Scope.provide(watch(core, grant, stationId), listener.scope);
        let userCount = 0;
        let stationCount = 0;

        for (const current of listeners) {
          if (current.metadata !== metadata) continue;

          if (current.userId === userId) userCount += 1;

          if (current.stationId === stationId) stationCount += 1;
        }

        if (userCount >= PER_USER || stationCount >= PER_STATION) {
          return yield* new RadioError({ reason: "capacity" });
        }

        listeners.add(listener);

        // HLS has no open response between segments. Keep watching through that gap.
        const retain = Effect.fnUntraced(function* (
          ticket: Redacted.Redacted,
          hold: Effect.Effect<void, never, Scope.Scope>,
        ) {
          const key = keyOf(ticket);
          const lastUsed = yield* Clock.currentTimeMillis;

          yield* Scope.provide(hold, listener.scope);

          if (hls.has(key)) return;

          listener.retained = true;
          hls.set(key, { listener, admission: grant.admission, access, lastUsed });
          yield* access.ended.pipe(
            Effect.andThen(
              Effect.gen(function* () {
                if (hls.get(key)?.listener !== listener) return;
                hls.delete(key);
                yield* Cache.set(ended, key, true);
                yield* close(listener);
              }),
            ),
            Effect.forkIn(owner),
          );
        }, Effect.uninterruptible);

        return { access, retain };
      },
    );

    return {
      join,
      playing: Effect.fnUntraced(function* (ticket) {
        const key = keyOf(ticket);
        yield* removeIdle;

        if (yield* Cache.has(ended, key)) return yield* new RadioError({ reason: "gone" });

        return hls.get(key);
      }),
    };
  },
);
