/** A Lar desktop app: Lar Movies or Lar Music. */
export type DesktopApp = "movies" | "music";

/** What a desktop app is called, and how its user agent names it. */
interface DesktopAppName {
  /** The app's name, such as `Lar Movies`. */
  readonly name: string;
  /** The token the app adds to its browser's user agent before a slash and its version. */
  readonly userAgentToken: string;
}

/**
 * Each desktop app's name and user agent token. The desktop apps add `LarMovies/<version>` or
 * `LarMusic/<version>` to Electron's user agent, which the web clients read with
 * {@link desktopAppIn}.
 */
export const DESKTOP_APPS = {
  movies: { name: "Lar Movies", userAgentToken: "LarMovies" },
  music: { name: "Lar Music", userAgentToken: "LarMusic" },
} as const satisfies Record<DesktopApp, DesktopAppName>;

const PATTERNS: ReadonlyArray<readonly [DesktopApp, RegExp]> = [
  ["movies", new RegExp(`\\b${DESKTOP_APPS.movies.userAgentToken}/\\d`, "u")],
  ["music", new RegExp(`\\b${DESKTOP_APPS.music.userAgentToken}/\\d`, "u")],
];

/** The Lar desktop app a user agent belongs to, or null for a browser. */
export const desktopAppIn = (userAgent: string): DesktopApp | null =>
  PATTERNS.find(([, pattern]) => pattern.test(userAgent))?.[0] ?? null;
