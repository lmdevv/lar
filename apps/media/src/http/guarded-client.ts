/**
 * HTTP requests to addresses outside input names, such as an image URL a provider answers with:
 * they reach public hosts only, so nothing on the household's network can be asked through them.
 * Node skips DNS for a literal address, so a caller checks each URL, redirects included, with
 * `publicHttpUrl` before `layer`'s client dials it.
 */
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { isIP, type LookupFunction } from "node:net";

import { NodeHttpClient } from "@effect/platform-node";
import { Layer } from "effect";
import type { HttpClient } from "effect/http";

import { isPublicAddress } from "./public-address.ts";

/** Resolves a host to every address it has, as Node's `dns.lookup` does with `all`. */
export type Lookup = (
  hostname: string,
  options: { readonly all: true },
  done: (error: NodeJS.ErrnoException | null, addresses: Array<LookupAddress>) => void,
) => void;

/** The host has an address that is not public, so nothing was sent to it. */
export class AddressNotPublic extends Error {
  readonly _tag = "AddressNotPublic" as const;

  constructor() {
    super("The host's address is not public");
  }
}

/**
 * `raw` as a URL the service may request for outside input: HTTP or HTTPS, without credentials,
 * and not a literal address that isn't public; else null. A host name's addresses are checked when
 * it is dialed.
 */
export const publicHttpUrl = (raw: string, base?: URL): URL | null => {
  const url = URL.parse(raw, base);

  if (
    url === null ||
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username !== "" ||
    url.password !== ""
  )
    return null;

  const address = url.hostname.replace(/^\[|\]$/gu, "");
  const family = isIP(address);

  return family === 0 || isPublicAddress({ address, family }) ? url : null;
};

/** Node connects only to the exact public addresses checked in its lookup callback. */
export const guardedLookup =
  (resolve: Lookup): LookupFunction =>
  (hostname, options, done) => {
    resolve(hostname, { all: true }, (error, records) => {
      if (error !== null) {
        done(error, "");

        return;
      }

      if (records.some((record) => !isPublicAddress(record))) {
        done(new AddressNotPublic(), "");

        return;
      }

      const matches =
        options.family === 4 || options.family === 6
          ? records.filter((record) => record.family === options.family)
          : records;

      const first = matches[0];

      if (first === undefined) {
        done(new Error("The host has no address"), "");

        return;
      }

      if (options.all === true) done(null, matches);
      else done(null, first.address, first.family);
    });
  };

/** A client that connects with `lookup` and answers redirects rather than following them. */
export const layerWith = (lookup: LookupFunction): Layer.Layer<HttpClient.HttpClient> =>
  NodeHttpClient.layerNodeHttpNoAgent.pipe(
    Layer.provide(NodeHttpClient.layerAgentOptions({ keepAlive: false, lookup })),
  );

/** The client for outside input: it dials public addresses only and follows no redirects. */
export const layer: Layer.Layer<HttpClient.HttpClient> = layerWith(guardedLookup(dnsLookup));
