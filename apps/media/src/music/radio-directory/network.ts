import { lookup, type LookupAddress } from "node:dns";
import { resolveSrv } from "node:dns/promises";
import { BlockList, isIP, type LookupFunction } from "node:net";

import { NodeHttpClient } from "@effect/platform-node";
import { Internal } from "@lar-media/contracts/errors";
import { Effect, Layer, Random } from "effect";
import type { HttpClient } from "effect/http";

const reserved = new BlockList();

for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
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
  reserved.addSubnet(network, prefix);
}

for (const [network, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const) {
  reserved.addSubnet(network, prefix, "ipv6");
}

const globalV6 = new BlockList();

globalV6.addSubnet("2000::", 3, "ipv6");

const publicAddress = (address: string): boolean => {
  const family = isIP(address);

  if (family === 4) return !reserved.check(address);

  return family === 6 && globalV6.check(address, "ipv6") && !reserved.check(address, "ipv6");
};

/** Excludes credentials and non-public literals from station metadata. Playback checks DNS independently. */
export const stationUrl = (text: string): string | null => {
  if (text === "" || text.length > 4096) return null;
  const url = URL.parse(text);

  if (
    url === null ||
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.href.length > 4096
  )
    return null;

  const host = url.hostname.replace(/^\[|\]$|\.+$/gu, "");

  if (isIP(host) !== 0) return publicAddress(host) ? url.href : null;

  return host.includes(".") &&
    !host.endsWith(".localhost") &&
    !host.endsWith(".local") &&
    host !== "metadata.google.internal" &&
    host !== "metadata.goog"
    ? url.href
    : null;
};

type Lookup = (
  hostname: string,
  options: { readonly all: true },
  done: (error: NodeJS.ErrnoException | null, addresses: Array<LookupAddress>) => void,
) => void;

/** Node connects only to the exact public addresses checked in its lookup callback. */
export const guardedLookup =
  (resolve: Lookup): LookupFunction =>
  (hostname, options, done) => {
    const reject = () => done(new Error("Radio Browser address unavailable"), "");

    resolve(hostname, { all: true }, (error, records) => {
      if (error !== null) return reject();

      if (
        records.some(({ address, family }) => isIP(address) !== family || !publicAddress(address))
      )
        return reject();

      const matches =
        options.family === 4 || options.family === 6
          ? records.filter((record) => record.family === options.family)
          : records;

      const first = matches[0];

      if (first === undefined) return reject();

      if (options.all === true) done(null, matches);
      else done(null, first.address, first.family);
    });
  };

/** The Node transport returns redirects to the provider without following them. */
export const clientLayer: Layer.Layer<HttpClient.HttpClient> =
  NodeHttpClient.layerNodeHttpNoAgent.pipe(
    Layer.provide(
      NodeHttpClient.layerAgentOptions({
        keepAlive: false,
        lookup: guardedLookup(lookup),
      }),
    ),
  );

/** Radio Browser advertises its HTTPS mirrors by SRV, with a shared DNS alias as fallback. */
export const servers = Effect.tryPromise({
  try: () => resolveSrv("_api._tcp.radio-browser.info"),
  catch: () => new Internal({ message: "Radio Browser discovery unavailable" }),
}).pipe(
  Effect.timeout("3 seconds"),
  Effect.orElseSucceed(() => []),
  Effect.flatMap((records) =>
    Random.shuffle(
      records.flatMap(({ name, port }) =>
        port === 443 ? [name.toLowerCase().replace(/\.$/u, "")] : [],
      ),
    ),
  ),
);
