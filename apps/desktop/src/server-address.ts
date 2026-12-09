import { candidatesFor, readHealth } from "@lar-media/mobile-core/server";
import type { ConnectFailure, Health } from "@lar-media/mobile-core/server";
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

const firstOrigin = async (
  probes: ReadonlyArray<Promise<Option.Option<Health>>>,
): Promise<Option.Option<ServerOrigin>> => {
  const [first, ...rest] = probes;

  if (first === undefined) return Option.none();

  const origin = Option.flatMap(await first, ({ url }) => originOf(url));

  return Option.isSome(origin) ? origin : firstOrigin(rest);
};

/**
 * Looks for the Lar server that typed text names, such as `nas.tailnet.ts.net` or a URL pasted
 * from a browser like `http://nixos:8080/movies/title/x`. Only the address's origin counts. Text
 * without a scheme tries https, then http. A server counts when its health check answers as a Lar
 * server's, and the origin found is the one that answered, after any redirect.
 */
export const findServer = async (text: string): Promise<FoundServer> => {
  const candidates = candidatesFor(text);

  if (candidates === null) return { ok: false, failure: "invalid" };

  const origins = [...new Set(candidates.flatMap((url) => Option.toArray(originOf(url))))];
  const found = await firstOrigin(origins.map(readHealth));

  return Option.match(found, {
    onNone: (): FoundServer => ({ ok: false, failure: "unreachable" }),
    onSome: (origin): FoundServer => ({ ok: true, origin }),
  });
};
