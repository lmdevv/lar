import { PlaybackSessionId } from "@lar-media/contracts/ids";
import { TranscodeCapacityReached } from "@lar-media/contracts/media-playback";
import { Context, Data, Deferred, Effect, Layer, Option, Predicate, Ref, Scope } from "effect";

import * as MediaConfig from "../media-config.ts";

/** Who a stream plays for, which sets its priority under a limit (ADR 0007, ADR 0014). */
export type Audience = "household" | "guest";

/** Who a slot is for: a stream's audience, or work nobody waits for, which any stream goes before. */
type Rank = Audience | "background";

export interface Claimant {
  /** A newer stream of a session takes over the places its session's older streams hold. */
  readonly sessionId: PlaybackSessionId;
  /**
   * The negotiation that started the stream, kept across resumes; higher is newer. It orders
   * guests: the line serves the lowest first, and the highest running guest is displaced first.
   */
  readonly ticket: number;
}

/**
 * A held slot, until the scope it was taken for closes. A running encoder stays counted for the
 * life of its scope—including while paused with `SIGSTOP`—because hardware encoders such as NVENC
 * keep their driver session open until the process is killed and reaped. Taking the slot on a
 * sequential scope before spawning the process guarantees the process is reaped before the slot is
 * released.
 */
export interface Held {
  /**
   * Completes once the holder may start its encoder, which is while fewer encoders than the limit
   * run, and counts it running from then on. Start the encoder only after it: the slots this one
   * took over may still be stopping theirs. Also completes, counting nothing, once the slot is
   * freed or displaced; the holder then starts no encoder.
   */
  readonly ready: Effect.Effect<void>;
  /**
   * Completes when a household stream takes this slot, or any stream that of background work. The
   * holder then stops its encoder; a stream keeps its session. Never completes for a household
   * holder.
   */
  readonly displaced: Effect.Effect<void>;
  readonly isLost: Effect.Effect<boolean>;
  /**
   * Takes this slot's place for the holder's next encoder, until `scope` closes, without waiting.
   * This slot keeps counting until it is freed, so the next encoder's `ready` waits for this one's
   * encoder to stop while the limit is reached. Once this slot lost its place, because a household
   * stream or a newer stream of the session took it, the new slot is displaced at once and takes
   * nothing.
   */
  readonly renew: (scope: Scope.Scope) => Effect.Effect<Held>;
}

/** A limit on the encoders that run at once. */
export interface Pool {
  readonly limit: number;
  /**
   * Takes a slot until `scope` closes, without waiting. When the limit is reached, takes the slots
   * of background work, then of the newest guests, running guests' before starting ones', until it
   * fits. Fails, taking none, when those are not enough. On a scope that already closed, or for a claimant a
   * newer stream of its session superseded, it takes nothing, and the slot it returns is
   * displaced, so its holder starts no encoder.
   */
  readonly household: (
    scope: Scope.Scope,
    claimant: Claimant,
  ) => Effect.Effect<Held, TranscodeCapacityReached>;
  /**
   * Takes a slot until `scope` closes, first waiting in a line served lowest ticket first while the
   * limit is reached or an older guest waits. A waiter whose session already holds a slot fits
   * sooner and is seated ahead of older waiters that do not fit. A guest takes the slot of background
   * work rather than wait. The wait can be interrupted, and
   * the caller bounds it. Closing `scope` leaves the line, ending the wait, or frees the slot. On a
   * scope that already closed, or once a newer stream of its session holds a slot, it takes
   * nothing, and the slot it returns is displaced.
   */
  readonly guest: (scope: Scope.Scope, claimant: Claimant) => Effect.Effect<Held>;
  /**
   * Takes a slot for work nobody waits for, until `scope` closes, once there is room and no guest
   * waits. Any stream that finds the limit reached takes the slot back, so its holder must be able
   * to start over.
   */
  readonly background: (scope: Scope.Scope) => Effect.Effect<Held>;
}

interface Slot {
  readonly id: number;
  readonly claimant: Claimant;
  readonly rank: Rank;
  readonly freed: Deferred.Deferred<void>;
  readonly displaced: Deferred.Deferred<void>;
  readonly takenOverBy: number | null;
  readonly running: boolean;
}

interface Waiter {
  readonly slot: Slot;
  readonly settled: Deferred.Deferred<void>;
}

interface State {
  readonly slots: ReadonlyMap<number, Slot>;
  readonly line: ReadonlyArray<Waiter>;
}

type Turn = Data.TaggedEnum<{
  Go: {};
  Wait: { readonly until: ReadonlyArray<Deferred.Deferred<void>> };
}>;

const Turn = Data.taggedEnum<Turn>();

type HouseholdDecision = Data.TaggedEnum<{
  Take: { readonly victims: ReadonlyArray<Slot> };
  Full: {};
  Lost: {};
}>;

const HouseholdDecision = Data.taggedEnum<HouseholdDecision>();

const takesOver = (claimant: Claimant, slot: Slot): boolean =>
  slot.takenOverBy === null &&
  slot.claimant.sessionId === claimant.sessionId &&
  slot.claimant.ticket <= claimant.ticket;

const placesAgainst = (slots: ReadonlyMap<number, Slot>, claimant: Claimant) =>
  [...slots.values()].filter((slot) => slot.takenOverBy === null && !takesOver(claimant, slot));

const supersedes = (slots: ReadonlyMap<number, Slot>, claimant: Claimant): boolean =>
  [...slots.values()].some(
    (slot) =>
      slot.takenOverBy === null &&
      slot.claimant.sessionId === claimant.sessionId &&
      slot.claimant.ticket > claimant.ticket,
  );

const newest = (slots: ReadonlyArray<Slot>): Slot | undefined =>
  slots.reduce<Slot | undefined>(
    (found, slot) =>
      found === undefined || slot.claimant.ticket > found.claimant.ticket ? slot : found,
    undefined,
  );

const runningFirst = (guests: ReadonlyArray<Slot>): Slot | undefined =>
  newest(guests.filter((slot) => slot.running)) ?? newest(guests);

const backgroundOf = (slots: ReadonlyArray<Slot>): Slot | undefined =>
  slots.find((slot) => slot.rank === "background");

const decideHousehold = (state: State, claimant: Claimant, limit: number): HouseholdDecision => {
  const places = placesAgainst(state.slots, claimant);
  const victims: Array<Slot> = [];

  while (places.length - victims.length >= limit) {
    const left = places.filter((slot) => !victims.includes(slot));
    const victim = backgroundOf(left) ?? runningFirst(left.filter((slot) => slot.rank === "guest"));

    if (victim === undefined) return HouseholdDecision.Full();
    victims.push(victim);
  }

  return HouseholdDecision.Take({ victims });
};

const seat = (
  slots: ReadonlyMap<number, Slot>,
  slot: Slot,
  victims: ReadonlyArray<Slot>,
): ReadonlyMap<number, Slot> => {
  const seated = new Map(slots);

  for (const other of slots.values()) {
    if (victims.includes(other) || takesOver(slot.claimant, other)) {
      seated.set(other.id, { ...other, takenOverBy: slot.id });
    }
  }

  return seated.set(slot.id, slot);
};

interface Filled {
  readonly seated: ReadonlyArray<Waiter>;
  /** Waiters a newer stream of their session took over while they waited; they take nothing. */
  readonly superseded: ReadonlyArray<Waiter>;
  /** Background work whose slots the seated guests took. */
  readonly displaced: ReadonlyArray<Slot>;
}

/** The background work whose slots let `waiter` fit, none when it fits already, or undefined. */
const roomFor = (
  slots: ReadonlyMap<number, Slot>,
  { slot }: Waiter,
  limit: number,
): ReadonlyArray<Slot> | undefined => {
  const places = placesAgainst(slots, slot.claimant);
  const excess = Math.max(0, places.length - limit + 1);

  const victims =
    slot.rank === "background"
      ? []
      : places.filter((place) => place.rank === "background").slice(0, excess);

  return victims.length === excess ? victims : undefined;
};

const fillLine = (state: State, limit: number): readonly [Filled, State] => {
  let slots = state.slots;
  const seated: Array<Waiter> = [];
  const superseded: Array<Waiter> = [];
  const displaced: Array<Slot> = [];
  const line: Array<Waiter> = [];

  for (const waiter of state.line) {
    if (supersedes(slots, waiter.slot.claimant)) {
      superseded.push(waiter);
      continue;
    }

    const victims = roomFor(slots, waiter, limit);

    if (victims === undefined) {
      line.push(waiter);
    } else {
      slots = seat(slots, waiter.slot, victims);
      seated.push(waiter);
      displaced.push(...victims);
    }
  }

  return [
    { seated, superseded, displaced },
    { slots, line },
  ];
};

const joinLine = (state: State, waiter: Waiter): State => {
  const ticket = waiter.slot.claimant.ticket;
  const behind = state.line.findIndex((other) => other.slot.claimant.ticket > ticket);
  const at = behind === -1 ? state.line.length : behind;

  return { ...state, line: [...state.line.slice(0, at), waiter, ...state.line.slice(at)] };
};

const remove = (state: State, id: number): readonly [ReadonlyArray<Slot>, State] => {
  const taker = state.slots.get(id)?.takenOverBy ?? null;
  const toHousehold = taker !== null && state.slots.get(taker)?.rank === "household";
  const slots = new Map<number, Slot>();
  const displaced: Array<Slot> = [];

  for (const slot of state.slots.values()) {
    if (slot.id === id) continue;

    if (slot.takenOverBy === id) {
      if (toHousehold && slot.rank !== "household") displaced.push(slot);
      slots.set(slot.id, { ...slot, takenOverBy: taker });
    } else {
      slots.set(slot.id, slot);
    }
  }

  return [displaced, { slots, line: state.line.filter((waiter) => waiter.slot.id !== id) }];
};

const startIfRoom = (state: State, id: number, limit: number): readonly [Turn, State] => {
  const slot = state.slots.get(id);

  if (slot === undefined || slot.running) return [Turn.Go(), state];
  const running = [...state.slots.values()].filter((other) => other.running);

  if (running.length < limit) {
    return [
      Turn.Go(),
      { ...state, slots: new Map(state.slots).set(id, { ...slot, running: true }) },
    ];
  }

  return [Turn.Wait({ until: [slot.freed, ...running.map((other) => other.freed)] }), state];
};

const settle = (waiters: ReadonlyArray<Waiter>) =>
  Effect.forEach(waiters, (waiter) => Deferred.succeed(waiter.settled, undefined), {
    discard: true,
  });

const displace = (slots: ReadonlyArray<Slot>) =>
  Effect.forEach(slots, (slot) => Deferred.succeed(slot.displaced, undefined), { discard: true });

const NOTHING_FILLED: Filled = { seated: [], superseded: [], displaced: [] };

const settleFilled = ({ seated, superseded, displaced }: Filled) =>
  displace([...displaced, ...superseded.map((waiter) => waiter.slot)]).pipe(
    Effect.andThen(settle([...superseded, ...seated])),
  );

/** Builds a limit of `limit` running encoders, a whole number of at least 1. */
export const make = Effect.fnUntraced(function* (limit: number) {
  const state = yield* Ref.make<State>({ slots: new Map(), line: [] });
  const ids = yield* Ref.make(0);

  const slotFor = (claimant: Claimant, rank: Rank) =>
    Effect.all({
      id: Ref.getAndUpdate(ids, (id) => id + 1),
      freed: Deferred.make<void>(),
      displaced: Deferred.make<void>(),
    }).pipe(
      Effect.map(({ id, freed, displaced }): Slot => ({
        id,
        claimant,
        rank,
        freed,
        displaced,
        takenOverBy: null,
        running: false,
      })),
    );

  const leave = (slot: Slot) =>
    Ref.modify(state, (current) => {
      const [displaced, left] = remove(current, slot.id);
      const [filled, next] = fillLine(left, limit);

      return [{ displaced, filled }, next] as const;
    }).pipe(
      Effect.flatMap(({ displaced, filled }) =>
        Effect.andThen(displace(displaced), settleFilled(filled)),
      ),
      Effect.andThen(Deferred.succeed(slot.freed, undefined)),
    );

  const ready = (slot: Slot): Effect.Effect<void> =>
    Deferred.isDone(slot.displaced).pipe(
      Effect.flatMap((displaced) =>
        displaced
          ? Effect.succeed(Turn.Go())
          : Ref.modify(state, (current) => startIfRoom(current, slot.id, limit)),
      ),
      Effect.flatMap(
        Turn.$match({
          Go: () => Effect.void,
          Wait: ({ until }) =>
            Effect.raceAll([slot.displaced, ...until].map((one) => Deferred.await(one))).pipe(
              Effect.andThen(Effect.suspend(() => ready(slot))),
            ),
        }),
      ),
    );

  const heldBy = (slot: Slot): Held => ({
    ready: ready(slot),
    displaced: slot.rank === "household" ? Effect.never : Deferred.await(slot.displaced),
    isLost: Effect.all([
      Deferred.isDone(slot.displaced),
      Deferred.isDone(slot.freed),
      Ref.get(state).pipe(Effect.map((current) => current.slots.get(slot.id)?.takenOverBy)),
    ]).pipe(
      Effect.map(
        ([displaced, freed, takenOverBy]) =>
          displaced || freed || (takenOverBy !== undefined && takenOverBy !== null),
      ),
    ),
    renew: (scope) => renew(slot, scope),
  });

  const renew = (previous: Slot, scope: Scope.Scope) =>
    Effect.gen(function* () {
      const slot = yield* slotFor(previous.claimant, previous.rank);

      const renewed = yield* Ref.modify(state, (current) => {
        const place = current.slots.get(previous.id);

        if (
          Predicate.isTagged(scope.state, "Closed") ||
          place === undefined ||
          place.takenOverBy !== null ||
          Deferred.isDoneUnsafe(place.displaced)
        ) {
          return [Option.none<Filled>(), current] as const;
        }

        const slots = new Map(current.slots)
          .set(place.id, { ...place, takenOverBy: slot.id })
          .set(slot.id, slot);

        const [filled, next] = fillLine({ ...current, slots }, limit);

        return [Option.some(filled), next] as const;
      });

      if (Option.isSome(renewed)) {
        yield* Scope.addFinalizer(scope, leave(slot));
        yield* settleFilled(renewed.value);
      } else {
        yield* Deferred.succeed(slot.displaced, undefined);
      }

      return heldBy(slot);
    }).pipe(Effect.uninterruptible);

  const household = (scope: Scope.Scope, claimant: Claimant) =>
    Effect.gen(function* () {
      const slot = yield* slotFor(claimant, "household");

      const [decision, filled] = yield* Ref.modify(
        state,
        (current): readonly [readonly [HouseholdDecision, Filled], State] => {
          if (Predicate.isTagged(scope.state, "Closed") || supersedes(current.slots, claimant)) {
            return [[HouseholdDecision.Lost(), NOTHING_FILLED], current];
          }

          const decided = decideHousehold(current, claimant, limit);

          if (!HouseholdDecision.$is("Take")(decided)) return [[decided, NOTHING_FILLED], current];

          const [taken, next] = fillLine(
            { ...current, slots: seat(current.slots, slot, decided.victims) },
            limit,
          );

          return [[decided, taken], next];
        },
      );

      return yield* HouseholdDecision.$match(decision, {
        Take: ({ victims }) =>
          Scope.addFinalizer(scope, leave(slot)).pipe(
            Effect.andThen(displace(victims)),
            Effect.andThen(settleFilled(filled)),
            Effect.as(heldBy(slot)),
          ),
        Full: () => Effect.fail(new TranscodeCapacityReached({ limit })),
        Lost: () => Deferred.succeed(slot.displaced, undefined).pipe(Effect.as(heldBy(slot))),
      });
    }).pipe(Effect.uninterruptible);

  const waitInLine = (scope: Scope.Scope, claimant: Claimant, rank: "guest" | "background") =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const slot = yield* slotFor(claimant, rank);

        if (Predicate.isTagged(scope.state, "Closed")) {
          yield* Deferred.succeed(slot.displaced, undefined);

          return heldBy(slot);
        }

        const waiter: Waiter = { slot, settled: yield* Deferred.make<void>() };

        const filled = yield* Ref.modify(state, (current) =>
          fillLine(joinLine(current, waiter), limit),
        );

        yield* settleFilled(filled);

        const finalize = leave(slot).pipe(
          Effect.andThen(Deferred.succeed(waiter.settled, undefined)),
        );

        yield* Scope.addFinalizer(scope, finalize);
        yield* restore(Deferred.await(waiter.settled)).pipe(Effect.onInterrupt(() => finalize));

        return heldBy(slot);
      }),
    );

  const background = (scope: Scope.Scope) =>
    Ref.getAndUpdate(ids, (id) => id + 1).pipe(
      Effect.flatMap((id) =>
        waitInLine(
          scope,
          {
            sessionId: PlaybackSessionId.make(`background-${String(id)}`),
            ticket: Number.MAX_SAFE_INTEGER,
          },
          "background",
        ),
      ),
    );

  return {
    limit,
    household,
    guest: (scope, claimant) => waitInLine(scope, claimant, "guest"),
    background,
  } satisfies Pool;
});

/** The server's limit on encoders that make video (`MAX_CONCURRENT_TRANSCODES`), for all of them. */
export class Transcodes extends Context.Service<Transcodes, Pool>()(
  "@lar-media/server/Transcodes",
) {}

/** The server's limit on encoders that make video. */
export const transcodesLayer: Layer.Layer<Transcodes, never, MediaConfig.Service> = Layer.effect(
  Transcodes,
  Effect.flatMap(MediaConfig.Service, ({ maxConcurrentTranscodes }) =>
    make(maxConcurrentTranscodes),
  ),
);
