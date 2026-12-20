import { AutoStart } from "@lar-media/sdk/effect";
import { Option, Schema } from "effect";

import { QualityChoice } from "@/playback/quality";

const QUALITY_KEY = "movies.quality.v1";

const CONNECTION_HINT_KEY = "movies.connection-hint.v1";

const decodeQuality = Schema.decodeUnknownOption(QualityChoice);

const read = (key: string): string | null => {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
};

const write = (key: string, value: string): void => {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage can be unavailable (private windows, quotas); the choice then lasts for this visit.
  }
};

const remove = (key: string): void => {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Storage can be unavailable (private windows, quotas); ignore removal failure.
  }
};

/** The stream quality last chosen in the player on this browser; `auto` when none. */
export const loadQualityChoice = (): QualityChoice =>
  Option.getOrElse(decodeQuality(read(QUALITY_KEY)), () => "auto" as const);

/** Remembers the stream quality chosen on this browser. */
export const saveQualityChoice = (choice: QualityChoice): void => {
  write(QUALITY_KEY, choice);
};

/** The short-lived device connection hint for Auto startup; null when absent, invalid, or expired. */
export const loadConnectionHint = (nowMs = Date.now()): AutoStart.ConnectionHint | null =>
  AutoStart.decodeConnectionHint(read(CONNECTION_HINT_KEY), nowMs);

/** Remembers a short-lived device connection hint for Auto startup. */
export const saveConnectionHint = (hint: AutoStart.ConnectionHint): void => {
  write(CONNECTION_HINT_KEY, AutoStart.encodeConnectionHint(hint));
};

/** Clears any cached Auto startup connection hint on this browser. */
export const clearConnectionHint = (): void => {
  remove(CONNECTION_HINT_KEY);
};
