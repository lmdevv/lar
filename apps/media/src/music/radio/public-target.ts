import type { LookupAddress } from "node:dns";
import { isIP, type LookupFunction } from "node:net";

import { Effect } from "effect";

import { isPublicAddress } from "../../http/public-address.ts";
import { isBlockedConvexTargetResolved } from "../../migration/source-plugin.ts";
import { RadioError } from "./source.ts";

/** Supplies all A and AAAA answers, including any disallowed addresses. */
export type Resolve = (hostname: string) => Promise<ReadonlyArray<LookupAddress>>;

const pinnedLookup =
  (host: string, addresses: ReadonlyArray<LookupAddress>): LookupFunction =>
  (hostname, options, done) => {
    const matching =
      options.family === 4 || options.family === 6
        ? addresses.filter((answer) => answer.family === options.family)
        : addresses;

    const first = matching[0];

    if (hostname !== host || first === undefined) {
      done(new Error("No permitted address"), "");

      return;
    }

    if (options.all === true) {
      done(null, [...matching]);

      return;
    }

    done(null, first.address, first.family);
  };

/**
 * Node skips lookup for literals, so check those here too. Keep the URL host for
 * TLS and Host, and give this hop's socket only the checked answers, with no second lookup.
 */
export const publicTarget = Effect.fnUntraced(function* (
  resolve: Resolve,
  raw: string,
  blockedOrigins: ReadonlyArray<string> = [],
) {
  const url = URL.parse(raw);
  const blocked = new RadioError({ reason: "blocked" });

  if (
    url === null ||
    raw.length > 8192 ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username !== "" ||
    url.password !== "" ||
    url.port === "0"
  )
    return yield* blocked;

  const host = url.hostname.replace(/^\[|\]$/gu, "");

  if (/(?:^|\.)(?:localhost|metadata\.google\.internal|metadata\.goog)\.*$/iu.test(host))
    return yield* blocked;

  const family = isIP(host);

  const addresses =
    family === 0
      ? yield* Effect.tryPromise({ try: () => resolve(host), catch: () => blocked })
      : [{ address: host, family }];

  if (addresses.length === 0 || !addresses.every(isPublicAddress)) return yield* blocked;

  const convex = yield* Effect.promise(() =>
    isBlockedConvexTargetResolved(
      url,
      addresses.map((record) => record.address),
      blockedOrigins,
      resolve,
    ),
  );

  if (convex) return yield* blocked;

  return { url, lookup: pinnedLookup(host, addresses) };
});
