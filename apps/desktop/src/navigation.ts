import { APP_IDS, BRANDS } from "./brands";
import type { Brand } from "./brands";
import type { ServerOrigin } from "./server-address";

/**
 * Where a link or new window the page asked for goes, while a redirect follows only `app`:
 *
 * - `app`: this window, which stays on the server;
 * - `home`: the account's app picker, which this window replaces with its own app, so a person
 *   who signs in lands back in this app;
 * - `browser`: the system browser, while this window stays where it was;
 * - `blocked`: nowhere.
 */
export type Destination =
  | { readonly kind: "app" }
  | { readonly kind: "home" }
  | { readonly kind: "browser" }
  | { readonly kind: "blocked" };

const APP: Destination = { kind: "app" };

const HOME: Destination = { kind: "home" };

const BROWSER: Destination = { kind: "browser" };

const BLOCKED: Destination = { kind: "blocked" };

/** The account client's app picker, which its router matches with or without a trailing slash. */
const HOME_PATH = /^\/home\/?$/iu;

const isUnder = (pathname: string, path: string): boolean =>
  pathname === path.replace(/\/$/u, "") || pathname.startsWith(path);

/**
 * Where `url` goes from a window of `brand` on `server`. Only http, https, and mailto leave the
 * app: anything else is blocked, so no other scheme reaches the system. Another origin and mail
 * open in the browser, and so does the other app's client on this server, which has its own app.
 */
export const destinationOf = (brand: Brand, server: ServerOrigin, url: string): Destination => {
  if (!URL.canParse(url)) return BLOCKED;

  const { protocol, origin, pathname } = new URL(url);

  if (protocol === "mailto:") return BROWSER;

  if (protocol !== "http:" && protocol !== "https:") return BLOCKED;

  if (origin !== server) return BROWSER;

  if (HOME_PATH.test(pathname)) return HOME;

  const otherApp = APP_IDS.some((id) => id !== brand.id && isUnder(pathname, BRANDS[id].path));

  return otherApp ? BROWSER : APP;
};
