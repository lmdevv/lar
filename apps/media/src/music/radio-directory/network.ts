import { resolveSrv } from "node:dns/promises";
import { isIP } from "node:net";

import { Internal } from "@lar-media/contracts/errors";
import { Effect, Random } from "effect";

import { publicHttpUrl } from "../../http/guarded-client.ts";

/** Excludes credentials and non-public literals from station metadata. Playback checks DNS independently. */
export const stationUrl = (text: string): string | null => {
  if (text === "" || text.length > 4096) return null;
  const url = publicHttpUrl(text);

  if (url === null || url.href.length > 4096) return null;

  const host = url.hostname.replace(/^\[|\]$|\.+$/gu, "");

  if (isIP(host) !== 0) return url.href;

  return host.includes(".") &&
    !host.endsWith(".localhost") &&
    !host.endsWith(".local") &&
    host !== "metadata.google.internal" &&
    host !== "metadata.goog"
    ? url.href
    : null;
};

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
