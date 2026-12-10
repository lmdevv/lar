import { Option, Schema } from "effect";

import { memoryListens, readListens, writeListens } from "./listen-store";
import type { EndedListen, ListenStore, PlayerSettings, ResumePoint } from "./playback-controller";
import { streamQualities } from "./stream-quality";
import type { StreamQuality } from "./stream-quality";

const QUALITY_KEY = "music.streamQuality";

const VOLUME_KEY = "music.volume";

const RESUME_KEY = "music.resume.v1";

const LISTENS_KEY = "music.listens.v1";

/** The part of `Storage` the player uses. */
interface KeyValueStorage {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
  readonly removeItem: (key: string) => void;
}

/** A storage that also lists its keys, as `Storage` does. */
interface ListedStorage extends KeyValueStorage {
  readonly length: number;
  readonly key: (index: number) => string | null;
}

/** The part of the Web Locks API (`navigator.locks`) the listen store uses. */
export interface ListenLocks {
  readonly request: (
    name: string,
    options: { readonly ifAvailable?: boolean },
    callback: (lock: { readonly name: string } | null) => Promise<void>,
  ) => Promise<void>;
}

/**
 * The browser's `localStorage`, or null where there is none (outside a browser) or where reading it
 * throws: with cookies blocked, Chrome throws on the `localStorage` getter itself.
 */
export const browserStorage = (): ListedStorage | null => {
  try {
    return "localStorage" in globalThis ? globalThis.localStorage : null;
  } catch {
    return null;
  }
};

/** Reads a key, treating a storage that throws (blocked cookies, Safari private mode) as empty. */
const readItem = (storage: KeyValueStorage | null, key: string): string | null => {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
};

/** Writes a key, or removes it for null, ignoring a storage that throws: the value then lasts for this page only. */
const writeItem = (storage: KeyValueStorage | null, key: string, value: string | null): void => {
  try {
    if (value === null) storage?.removeItem(key);
    else storage?.setItem(key, value);
  } catch {}
};

const Volume = Schema.FiniteFromString.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

const decodeVolume = Schema.decodeUnknownOption(Volume);

const ResumeJson = Schema.fromJsonString(
  Schema.Struct({
    itemId: Schema.String,
    positionMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
);

const decodeResume = Schema.decodeUnknownOption(ResumeJson);

const encodeResume = Schema.encodeSync(ResumeJson);

/**
 * What this browser chose the last time, for a session whose settings the core cannot keep for
 * this device, or before they load: quality and volume as this browser left them.
 */
export const browserSettings = (
  storage: KeyValueStorage | null,
  gapless: boolean,
): PlayerSettings => {
  const quality = readItem(storage, QUALITY_KEY);

  return {
    quality: streamQualities.find((known) => known === quality) ?? "lossless",
    volume: Option.getOrElse(decodeVolume(readItem(storage, VOLUME_KEY)), () => 1),
    gapless,
  };
};

/** Remembers the quality chosen on this browser. */
export const saveBrowserQuality = (
  storage: KeyValueStorage | null,
  quality: StreamQuality,
): void => {
  writeItem(storage, QUALITY_KEY, quality);
};

/** Remembers the volume chosen on this browser. */
export const saveBrowserVolume = (storage: KeyValueStorage | null, volume: number): void => {
  writeItem(storage, VOLUME_KEY, String(volume));
};

/** Where this browser left the playing song, kept across page loads so a reload resumes it. */
export const browserResume = (storage: KeyValueStorage | null) => ({
  load: (): ResumePoint | null => Option.getOrNull(decodeResume(readItem(storage, RESUME_KEY))),
  save: (point: ResumePoint | null): void => {
    writeItem(storage, RESUME_KEY, point === null ? null : encodeResume(point));
  },
});

/** The keys `storage` holds that start with `prefix`, or none where listing them throws. */
const keysStarting = (storage: ListedStorage, prefix: string): ReadonlyArray<string> => {
  try {
    return Array.from({ length: storage.length }, (_, at) => storage.key(at)).filter(
      (key): key is string => key?.startsWith(prefix) === true,
    );
  } catch {
    return [];
  }
};

/**
 * Where this browser keeps `person`'s starts not sent to the listening log yet. Each tab keeps its
 * own slot and holds a Web Lock named for it while it lives, so a later tab takes a closed tab's
 * slot, and never a live one's. Without storage or Web Locks, which only a secure context has, it
 * keeps them only while the tab lives.
 */
export const browserListens = (
  storage: ListedStorage | null,
  locks: ListenLocks | undefined,
  person: string,
): ListenStore => {
  if (storage === null || locks === undefined) return memoryListens();

  const prefix = `${LISTENS_KEY}:${person}:`;
  // A secure context, as Web Locks are, so `randomUUID` is there too.
  const own = `${prefix}${crypto.randomUUID()}`;

  const read = (key: string): ReadonlyArray<EndedListen> => readListens(readItem(storage, key));

  const write = (key: string, listens: ReadonlyArray<EndedListen>): void => {
    writeItem(storage, key, writeListens(listens));
  };

  let held = false;

  // Held until the tab closes. No other tab knows its name, so it is granted at once; a browser
  // that refuses it leaves this tab keeping nothing past itself.
  const holding = new Promise<void>((settled) => {
    void locks
      .request(own, {}, () => {
        held = true;
        settled();

        return new Promise<void>(() => {});
      })
      .catch(() => {
        settled();
      });
  });

  return {
    takeLeft: async () => {
      await holding;

      if (!held) return [];
      const taken: Array<EndedListen> = [];

      await Promise.all(
        keysStarting(storage, prefix)
          .filter((key) => key !== own)
          .map((key) =>
            // Granted only once the tab that held it closed.
            locks.request(key, { ifAvailable: true }, async (lock) => {
              if (lock === null) return;
              taken.push(...read(key));
              // Kept in this tab's slot before the closed tab's goes, so a close now loses none.
              write(own, taken);
              writeItem(storage, key, null);
            }),
          ),
      );

      return taken;
    },
    keep: (listens) => {
      if (held) write(own, listens);
    },
  };
};
