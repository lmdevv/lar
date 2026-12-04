/**
 * The guest address (ADR 0007): the public origin guest links open at, such as
 * `https://media.example.ts.net`, set once for the install with `MEDIA_GUEST_URL`. The core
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
