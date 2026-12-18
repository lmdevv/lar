import type { LookupAddress } from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";

import { Effect } from "effect";

import { isBlockedConvexTargetResolved } from "../../migration/source-plugin.ts";
import { RadioError } from "./source.ts";

/** Supplies all A and AAAA answers, including any disallowed addresses. */
export type Resolve = (hostname: string) => Promise<ReadonlyArray<LookupAddress>>;

const special = new BlockList();

for (const [address, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["168.63.129.16", 32], // Azure platform services
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) {
  special.addSubnet(address, bits);
}

// Only global unicast IPv6, excluding special assignments, documentation and 6to4.
// This also rules out mapped IPv4, NAT64, unique-local and link-local addresses.
const unicast = new BlockList();

unicast.addSubnet("2000::", 3, "ipv6");

for (const [address, bits] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const) {
  special.addSubnet(address, bits, "ipv6");
}

const isPublic = ({ address, family }: LookupAddress): boolean => {
  if (address.includes("%") || isIP(address) !== family) return false;

  return family === 4
    ? !special.check(address)
    : family === 6 && unicast.check(address, "ipv6") && !special.check(address, "ipv6");
};

const pinnedLookup =
  (host: string, addresses: ReadonlyArray<LookupAddress>): LookupFunction =>
  (hostname, options, done) => {
    const matching =
      options.family === 4 || options.family === 6
        ? addresses.filter((answer) => answer.family === options.family)
        : addresses;

    const first = matching[0];

    if (hostname !== host || first === undefined)
      return done(new Error("No permitted address"), "");

    if (options.all === true) return done(null, [...matching]);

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

  if (addresses.length === 0 || !addresses.every(isPublic)) return yield* blocked;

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
