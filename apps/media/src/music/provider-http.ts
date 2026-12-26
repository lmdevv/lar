/** What music's clients of online providers share. */
import packageJson from "../../package.json" with { type: "json" };

/** The User-Agent providers ask clients to send: the app, its version, and where it lives. */
export const USER_AGENT = `lar/${packageJson.version} (+https://github.com/lmdevv/lar)`;

/** How many milliseconds after `now` a `Retry-After` header names, or null when unreadable. */
export const retryAfterOf = (value: string, now: number): number | null => {
  const seconds = Number(value.trim());

  if (value.trim() !== "" && Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(value);

  return Number.isNaN(at) ? null : Math.max(0, at - now);
};
