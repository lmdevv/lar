/**
 * Parsing and formatting for Apple TV local setup QR links:
 * `movies://set-up-tv?hosts=192.168.1.5,10.0.0.7&port=53211&key=<base64url>`
 * and `music://set-up-tv?...`.
 *
 * Parsed with patterns rather than `URL`, matching `scanned-code.ts`. Only private and link-local
 * literal IPv4 addresses (`10/8`, `172.16/12`, `192.168/16`, `169.254/16`), valid TCP ports, and
 * 32-byte unpadded base64url keys are accepted.
 */

import { Predicate } from "effect";

/** Maximum number of candidate local IPv4 hosts carried by one TV setup QR code. */
export const MAX_TV_SETUP_HOSTS = 4;

/** URL scheme each TV app uses in its setup QR code; both iPhone apps read both schemes. */
export type TvSetupScheme = "movies" | "music";

/** Connection details carried by a TV's setup QR code. */
export interface TvSetupLink {
  readonly hosts: ReadonlyArray<string>;
  readonly port: number;
  readonly key: string;
}

/** Query parameters carried by the `/set-up-tv` route. */
export type TvSetupRouteParams = {
  readonly hosts: string;
  readonly port: string;
  readonly key: string;
};

const IPV4_LITERAL =
  /^(?<a0>0|[1-9]\d{0,2})\.(?<a1>0|[1-9]\d{0,2})\.(?<a2>0|[1-9]\d{0,2})\.(?<a3>0|[1-9]\d{0,2})$/u;

const PORT_LITERAL = /^[1-9]\d{0,4}$/u;

/**
 * 32 bytes in unpadded base64url are 43 characters; the final 4 data bits leave 2 trailing zero
 * bits, so the 43rd character's 6-bit index is a multiple of 4.
 */
const KEY_BASE64URL_32 = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u;

const SETUP_LINK = /^(?:movies|music):\/\/set-up-tv\/?\?(?<query>[^#\s]+)$/iu;

const decodeParam = (value: string): string | null => {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
};

/**
 * Whether `host` is a literal IPv4 address in `10/8`, `172.16/12`, `192.168/16`, or `169.254/16`.
 */
export const isLocalSetupHost = (host: string): boolean => {
  const groups = IPV4_LITERAL.exec(host)?.groups;

  if (groups === undefined) return false;

  const a0 = Number(groups["a0"]);
  const a1 = Number(groups["a1"]);
  const a2 = Number(groups["a2"]);
  const a3 = Number(groups["a3"]);

  if (a0 > 255 || a1 > 255 || a2 > 255 || a3 > 255) return false;

  if (a0 === 10) return true;

  if (a0 === 172 && a1 >= 16 && a1 <= 31) return true;

  if (a0 === 192 && a1 === 168) return true;

  return a0 === 169 && a1 === 254;
};

/** Keeps unique private/link-local IPv4 addresses from `hosts`, capped at `MAX_TV_SETUP_HOSTS`. */
export const filterLocalSetupHosts = (hosts: ReadonlyArray<string>): ReadonlyArray<string> => {
  const unique: Array<string> = [];

  for (const host of hosts) {
    if (!isLocalSetupHost(host) || unique.includes(host)) continue;

    unique.push(host);

    if (unique.length === MAX_TV_SETUP_HOSTS) break;
  }

  return unique;
};

/** Whether `key` is a canonical unpadded base64url encoding of exactly 32 bytes. */
export const isValidSetupKey = (key: string): boolean => KEY_BASE64URL_32.test(key);

const parseTvSetupParts = (
  hostsText: string | undefined,
  portText: string | undefined,
  keyText: string | undefined,
): TvSetupLink | null => {
  if (hostsText === undefined || portText === undefined || keyText === undefined) return null;

  if (!PORT_LITERAL.test(portText)) return null;

  const port = Number(portText);

  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  if (!isValidSetupKey(keyText)) return null;

  const rawHosts = hostsText.split(",");

  if (rawHosts.length === 0 || rawHosts.length > MAX_TV_SETUP_HOSTS) return null;

  const hosts: Array<string> = [];

  for (const host of rawHosts) {
    if (!isLocalSetupHost(host)) return null;

    if (!hosts.includes(host)) hosts.push(host);
  }

  return { hosts, port, key: keyText };
};

/**
 * Parses a TV setup QR link for either the `movies://` or `music://` scheme, returning null for
 * any malformed link, non-private host, extra hosts, bad port, or non-32-byte key.
 */
export const parseTvSetupLink = (text: string): TvSetupLink | null => {
  const match = SETUP_LINK.exec(text.trim());
  const query = match?.groups?.["query"];

  if (query === undefined) return null;

  let hosts: string | undefined;
  let port: string | undefined;
  let key: string | undefined;

  for (const pair of query.split("&")) {
    const separator = pair.indexOf("=");

    if (separator <= 0) return null;

    const name = pair.slice(0, separator);
    const decoded = decodeParam(pair.slice(separator + 1));

    if (decoded === null) return null;

    if (name === "hosts") {
      if (hosts !== undefined) return null;
      hosts = decoded;
    } else if (name === "port") {
      if (port !== undefined) return null;
      port = decoded;
    } else if (name === "key") {
      if (key !== undefined) return null;
      key = decoded;
    } else {
      return null;
    }
  }

  return parseTvSetupParts(hosts, port, key);
};

/** Raw query params passed into `/set-up-tv` by Expo Router or a caller. */
export interface TvSetupRawParams {
  readonly hosts?: string | ReadonlyArray<string> | undefined;
  readonly port?: string | ReadonlyArray<string> | undefined;
  readonly key?: string | ReadonlyArray<string> | undefined;
}

const singleParam = (value: string | ReadonlyArray<string> | undefined): string | undefined =>
  value === undefined || Predicate.isString(value) ? value : value[0];

/**
 * Parses `/set-up-tv` route params (from a deep link or scanner navigation) into a `TvSetupLink`.
 */
export const parseTvSetupParams = (params: TvSetupRawParams): TvSetupLink | null =>
  parseTvSetupParts(singleParam(params.hosts), singleParam(params.port), singleParam(params.key));

/** Formats `link` as the QR code payload for `scheme`. */
export const formatTvSetupLink = (scheme: TvSetupScheme, link: TvSetupLink): string =>
  `${scheme}://set-up-tv?hosts=${link.hosts.join(",")}&port=${String(link.port)}&key=${link.key}`;

/** Formats `link` as Expo Router query params for `/set-up-tv`. */
export const tvSetupRouteParams = (link: TvSetupLink): TvSetupRouteParams => ({
  hosts: link.hosts.join(","),
  port: String(link.port),
  key: link.key,
});
