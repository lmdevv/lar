/**
 * The guest address (ADR 0007): the public origin guest links open at, such as
 * `https://media.example.ts.net`, set once for the install with `LAR_GUEST_URL`. The core
 * builds links on it, and the media service and Caddy serve guest links alone there.
 *
 * Plain TypeScript with no Effect import, as the core's Convex functions read it.
 */

const urlOf = (text: string): URL | null => {
  try {
    return new URL(text);
  } catch {
    return null;
  }
};

/**
 * `text` as a guest address: an http or https origin with no path, query, fragment, or
 * credentials, written as `URL` writes an origin (lowercase host, no default port). Null for
 * anything else.
 */
export const guestOrigin = (text: string): string | null => {
  const url = urlOf(text.trim());

  return url !== null &&
    (url.protocol === "https:" || url.protocol === "http:") &&
    url.username === "" &&
    url.password === "" &&
    url.pathname === "/" &&
    url.search === "" &&
    url.hash === ""
    ? url.origin
    : null;
};

/**
 * The host a door answers to, from a `Host` header such as `Guests.Example.:8443`: its host name,
 * lowercase and without DNS's root dot, port aside, so it reads `guests.example`. Null for a host
 * `URL` cannot read. The media service tells its doors apart with it, and the image's Caddy start
 * (`s6-rc.d/caddy/run`) and the NixOS module write `LAR_GUEST_HOST` by the same rule.
 */
export const doorHostOf = (host: string): string | null =>
  urlOf(`http://${host}`)?.hostname.toLowerCase().replace(/\.$/u, "") ?? null;
