import {
  addressBudgets,
  admit,
  budgetAddress,
  canonicalAddress,
} from "@lar-media/contracts/rate-limit";
import type { Admission, AddressBucket, Door } from "@lar-media/contracts/rate-limit";
import type { PassDoor } from "@lar-media/contracts/sign-in";
import { Clock, Context, Effect, Layer, Option } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as MediaConfig from "../media-config.ts";
import { doorOf } from "./doors.ts";

/** Token-bucket capacity and refill rate for {@link makeLimiter}. */
export interface Budget {
  readonly burst: number;
  readonly perSecond: number;
}

const BUDGETS: ReadonlyArray<readonly [prefix: string, budget: Budget]> = [
  ["/artwork/", { burst: 600, perSecond: 100 }],
  ["/api/health", { burst: 60, perSecond: 10 }],
  ["/api/client-config", { burst: 60, perSecond: 10 }],
];

const MAX_BUCKETS = 10_000;

/**
 * Token buckets by key, refilled lazily. At `maxBuckets` the least recently used bucket is
 * forgotten (a quiet address, which has refilled anyway), so many new addresses cannot reset the
 * busy ones.
 */
const makeBucketStore = <B>(maxBuckets: number) => {
  const buckets = new Map<string, B>();

  return {
    /** Takes `key`'s bucket out, making room for it as the most recently used. */
    take: (key: string): B | undefined => {
      const previous = buckets.get(key);

      buckets.delete(key);

      if (buckets.size >= maxBuckets) {
        const oldest = buckets.keys().next();

        if (oldest.done !== true) buckets.delete(oldest.value);
      }

      return previous;
    },
    keep: (key: string, bucket: B): void => {
      buckets.set(key, bucket);
    },
  };
};

export const makeLimiter = (maxBuckets = MAX_BUCKETS) => {
  const buckets = makeBucketStore<AddressBucket>(maxBuckets);

  return (
    keyed: ReadonlyArray<readonly [key: string, budget: Budget]>,
    now: number,
    cost = 1,
  ): Option.Option<number> => {
    const refilled = keyed.map(([key, budget]) => {
      const previous = buckets.take(key) ?? { tokens: budget.burst, updatedAt: now };

      const tokens = Math.min(
        budget.burst,
        previous.tokens + ((now - previous.updatedAt) / 1000) * budget.perSecond,
      );

      return { key, budget, tokens };
    });

    const waits = refilled.flatMap(({ budget, tokens }) =>
      tokens < cost ? [Math.ceil((cost - tokens) / budget.perSecond)] : [],
    );

    for (const { key, tokens } of refilled) {
      buckets.keep(key, { tokens: waits.length === 0 ? tokens - cost : tokens, updatedAt: now });
    }

    return waits.length === 0 ? Option.none() : Option.some(Math.max(...waits));
  };
};

/** `response` telling its client to wait `seconds` before it tries again. */
export const retryAfter = (
  response: HttpServerResponse.HttpServerResponse,
  seconds: number,
): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.setHeader(response, "retry-after", String(seconds));

/** Whether a canonical address (`canonicalAddress`) is the loopback interface's. */
const isLoopback = (address: string): boolean => address === "::1" || address.startsWith("127.");

/** The canonical address of a request's peer, `unknown` when the socket names none. */
const peerAddress = (peer: Option.Option<string>): string =>
  canonicalAddress(Option.getOrElse(peer, () => "unknown"));

/**
 * The client a request came from. The installs put Caddy in front on loopback, and Caddy always
 * sets `X-Forwarded-For` to the client it resolved (through LAR_TRUSTED_PROXIES), so the header
 * counts only from a loopback peer, and only its last entry. A client that reaches the service
 * directly is its own peer, whatever header it sends. The answer is canonical
 * (`canonicalAddress`), so one client has one bucket however its address is written.
 */
export const clientAddress = (
  peer: Option.Option<string>,
  forwardedFor: string | undefined,
): string => {
  const direct = peerAddress(peer);
  const forwarded = isLoopback(direct) ? forwardedFor?.split(",").at(-1)?.trim() : undefined;

  return forwarded === undefined || forwarded === "" ? direct : canonicalAddress(forwarded);
};

interface LimitedRequest {
  readonly pathname: string;
  readonly peer: Option.Option<string>;
  readonly forwardedFor: string | undefined;
  /** The install's door it came in at (`doorOf`), which Caddy names and no client can. */
  readonly at: PassDoor;
}

/**
 * The seconds `request` must wait, or none, by its `clientAddress` at its door, so nothing done
 * at the guest door spends the household's. The one caller never limited is a loopback peer
 * without the header: the container's health check, which bypasses Caddy, since every request
 * through Caddy carries it.
 */
export const limitRequest = (
  take: ReturnType<typeof makeLimiter>,
  request: LimitedRequest,
  now: number,
): Option.Option<number> => {
  const limited = BUDGETS.find(([prefix]) => request.pathname.startsWith(prefix));

  if (limited === undefined) return Option.none();

  if (isLoopback(peerAddress(request.peer)) && request.forwardedFor === undefined) {
    return Option.none();
  }

  const [prefix, budget] = limited;

  return take(
    [
      [
        `${prefix}\u0000${request.at}\u0000${budgetAddress(clientAddress(request.peer, request.forwardedFor))}`,
        budget,
      ],
    ],
    now,
  );
};

/**
 * The bucket key of `address` through `door` at the install's door `at`: the client it counts as
 * (`budgetAddress`), apart at each.
 */
const doorKey = (door: Door, at: PassDoor, address: string): string =>
  `${door}\u0000${at}\u0000${budgetAddress(address)}`;

/** Doors whose calls take one up front and may give it back. */
export interface RefundedDoors {
  /**
   * Spends one call through `door` for `address` at the install's door `at`, or refuses it while
   * the bucket is empty.
   */
  readonly take: (door: Door, at: PassDoor, address: string, now: number) => Admission;
  /** Returns the call `take` spent, for a call that worked. */
  readonly giveBack: (door: Door, at: PassDoor, address: string) => void;
}

/**
 * One bucket per door of `@lar-media/contracts/rate-limit`, install door (`PassDoor`), and client
 * (`budgetAddress`), kept as `makeLimiter` keeps its buckets, deciding each call with the
 * contract's `admit`. The install's door is Caddy's mark, so nothing done at the guest door spends
 * a household budget. `take` spends one up front, so concurrent calls cannot all pass a door with
 * one call left; a call that costs its address only when it fails hands it back with `giveBack`
 * once it worked.
 */
export const makeRefundedDoors = (maxBuckets = MAX_BUCKETS): RefundedDoors => {
  const buckets = makeBucketStore<AddressBucket>(maxBuckets);

  return {
    take: (door: Door, at: PassDoor, address: string, now: number): Admission => {
      const key = doorKey(door, at, address);
      const admission = admit(door, buckets.take(key), now);

      buckets.keep(key, admission.bucket);

      return admission;
    },
    giveBack: (door: Door, at: PassDoor, address: string): void => {
      const key = doorKey(door, at, address);
      const bucket = buckets.take(key);

      if (bucket !== undefined) {
        buckets.keep(key, {
          ...bucket,
          tokens: Math.min(addressBudgets[door].burst, bucket.tokens + 1),
        });
      }
    },
  };
};

/**
 * Every client address's `signIn` budget at each install door, one for each way the server lets a
 * client try a credential: the sign-in boundary spends one per sign-in, and `/mcp` one per key the
 * core refuses. Both take from this one store, so an address that tries passwords and keys at one
 * door has one budget there.
 */
export class SignInBudget extends Context.Service<SignInBudget, RefundedDoors>()(
  "@lar-media/server/SignInBudget",
) {}

/** One `SignInBudget` for the process, every bucket full. */
export const signInBudgetLayer: Layer.Layer<SignInBudget> = Layer.sync(SignInBudget, () =>
  makeRefundedDoors(),
);

/** Limits the unauthenticated routes by client address and install door. */
export const layer: Layer.Layer<never, never, HttpRouter.HttpRouter | MediaConfig.Service> =
  Layer.unwrap(
    Effect.gen(function* () {
      const take = makeLimiter();
      const config = yield* MediaConfig.Service;

      return HttpRouter.middleware(
        (httpEffect) =>
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;

            const wait = limitRequest(
              take,
              {
                pathname: new URL(request.url, "http://media.invalid").pathname,
                peer: request.remoteAddress,
                forwardedFor: request.headers["x-forwarded-for"],
                at: doorOf(request.headers["host"], config).kind,
              },
              yield* Clock.currentTimeMillis,
            );

            return Option.isSome(wait)
              ? retryAfter(
                  HttpServerResponse.text("Too many requests", {
                    status: 429,
                    headers: { "cache-control": "no-store" },
                  }),
                  wait.value,
                )
              : yield* httpEffect;
          }),
        { global: true },
      );
    }),
  );
