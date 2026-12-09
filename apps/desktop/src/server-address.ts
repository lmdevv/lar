import { candidatesFor, readHealth } from "@lar-media/mobile-core/server";
import type { ConnectFailure, Fetch } from "@lar-media/mobile-core/server";
import { Option, Schema } from "effect";

const isOrigin = (text: string): boolean => {
  if (!URL.canParse(text)) return false;

  const url = new URL(text);

  return (url.protocol === "http:" || url.protocol === "https:") && url.origin === text;
};

/**
 * A Lar server's address as an origin only, such as `https://nas.tailnet.ts.net` or
 * `http://nixos:8080`: a scheme, host, and port, with no path. The app loads every page from it.
 */
export const ServerOrigin = Schema.String.check(
  Schema.makeFilter(isOrigin, { title: "an http or https origin" }),
).pipe(Schema.brand("ServerOrigin"));

/** A Lar server's address as an origin only, such as `https://nas.tailnet.ts.net`. */
export type ServerOrigin = typeof ServerOrigin.Type;

/** Reads text that is exactly an origin, as the app saved it; none for anything else. */
export const parseServerOrigin: (text: string) => Option.Option<ServerOrigin> =
  Schema.decodeUnknownOption(ServerOrigin);

/** Why typed text named no Lar server: it is not an address, or no Lar server answers there. */
export type FindServerFailure = Extract<ConnectFailure, "invalid" | "unreachable">;

/** What looking for a Lar server at typed text found. */
export type FoundServer =
  | { readonly ok: true; readonly origin: ServerOrigin }
  | { readonly ok: false; readonly failure: FindServerFailure };

const originOf = (url: string): Option.Option<ServerOrigin> =>
  URL.canParse(url) ? parseServerOrigin(new URL(url).origin) : Option.none();

/** Sends one request: the global `fetch`, or Electron's `net.fetch` in the app. */
export type Send = (url: string, init: RequestInit) => Promise<Response>;

/** The first origin, in order, whose check answers yes; each check is already running. */
const firstAnswering = async (
  checks: ReadonlyArray<readonly [ServerOrigin, Promise<boolean>]>,
): Promise<Option.Option<ServerOrigin>> => {
  const [first, ...rest] = checks;

  if (first === undefined) return Option.none();

  return (await first[1]) ? Option.some(first[0]) : firstAnswering(rest);
};

/**
 * Looks for the Lar server that typed text names, such as `nas.tailnet.ts.net` or a URL pasted
 * from a browser like `http://nixos:8080/movies/title/x`. Only the address's origin counts. Text
 * without a scheme tries https, then http. A server counts when its health check answers as a Lar
 * server's at that origin itself: a redirect counts as no answer, since the window keeps to the
 * origin it saves and sends pages on any other to the browser.
 */
export const findServer = async (text: string, send: Send = fetch): Promise<FoundServer> => {
  const candidates = candidatesFor(text);

  if (candidates === null) return { ok: false, failure: "invalid" };

  const origins = [...new Set(candidates.flatMap((url) => Option.toArray(originOf(url))))];
  const direct: Fetch = (url, init) => send(url, { ...init, redirect: "error" });

  const checks = origins.map(
    (origin) => [origin, readHealth(origin, direct).then(Option.isSome)] as const,
  );

  return Option.match(await firstAnswering(checks), {
    onNone: (): FoundServer => ({ ok: false, failure: "unreachable" }),
    onSome: (origin): FoundServer => ({ ok: true, origin }),
  });
};
