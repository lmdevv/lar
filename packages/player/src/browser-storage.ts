import { randomUuid } from "@lar-media/ui/lib/secure-context";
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
 * How one tab tells the slots of the origin's open tabs from those of closed ones, so a later tab
 * takes what a closed tab left and never what a live tab keeps.
 */
export interface OpenTabs {
  /**
   * Marks `slot` as this tab's while the tab lives. Answers false where the browser refuses, which
   * leaves the tab keeping nothing past itself.
   */
  readonly hold: (slot: string) => Promise<boolean>;
  /** Calls `take` with each of `slots` whose tab has closed. */
  readonly takeClosed: (
    slots: ReadonlyArray<string>,
    take: (slot: string) => void,
  ) => Promise<void>;
  /** Releases the channel or lock handle when this player is disposed. */
  readonly close: () => void;
}

/**
 * Open tabs by Web Lock, in a secure context: each tab holds a lock named for its slot until it
 * closes, and a slot whose lock is free belongs to a closed tab. The lock also makes each closed
 * slot go to one tab.
 */
export const lockedTabs = (locks: ListenLocks): OpenTabs => {
  let closed = false;
  let release: (() => void) | null = null;
  const pendingHolds = new Set<(held: boolean) => void>();

  return {
    // Held until the tab or player closes. No other tab knows its name, so it is granted at once.
    hold: (slot) =>
      closed
        ? Promise.resolve(false)
        : new Promise<boolean>((settled) => {
            pendingHolds.add(settled);

            const finish = (held: boolean): void => {
              pendingHolds.delete(settled);
              settled(held);
            };

            void locks
              .request(slot, {}, () => {
                if (closed) {
                  finish(false);

                  return Promise.resolve();
                }

                finish(true);

                return new Promise<void>((resolve) => {
                  release = resolve;
                });
              })
              .catch(() => {
                finish(false);
              });
          }),
    takeClosed: async (slots, take) => {
      if (closed || slots.length === 0) return;

      await Promise.all(
        slots.map((slot) =>
          locks.request(slot, { ifAvailable: true }, async (lock) => {
            if (closed || lock === null) return;
            take(slot);
          }),
        ),
      );
    },
    close: () => {
      if (closed) return;
      closed = true;

      for (const settled of pendingHolds) settled(false);
      pendingHolds.clear();
      release?.();
      release = null;
    },
  };
};

/** How long a roll call waits for the open tabs to answer. */
const ROLL_CALL_MS = 1_000;

const RollCall = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("asking") }),
  Schema.Struct({ kind: Schema.Literal("open"), slot: Schema.String }),
]);

const decodeRollCall = Schema.decodeUnknownOption(RollCall);

type RollCall = typeof RollCall.Type;

/**
 * Open tabs by roll call on a `BroadcastChannel`, which works without a secure context: a tab asks,
 * each open tab answers with its slot, and a slot nobody answered for within a second belongs to a
 * closed tab. A background tab answers at once, since browsers slow its timers and not its
 * messages. A tab the browser froze can't answer, so its slot goes as it stood when last kept, and
 * the starts it later sends again record once. Two tabs that open together may both take one
 * closed slot, which records once too.
 */
export const answeringTabs = (channel: BroadcastChannel): OpenTabs => {
  const open = new Set<string>();
  const pendingCalls = new Set<() => void>();
  let own: string | null = null;
  let closed = false;
  const isClosed = (): boolean => closed;
  const broadcast: (message: RollCall) => void = channel.postMessage.bind(channel);

  const onMessage = ({ data }: MessageEvent): void => {
    if (isClosed()) return;

    const message = Option.getOrNull(decodeRollCall(data));

    if (message?.kind === "asking" && own !== null) broadcast({ kind: "open", slot: own });

    if (message?.kind === "open") open.add(message.slot);
  };

  channel.addEventListener("message", onMessage);

  return {
    hold: (slot) => {
      if (isClosed()) return Promise.resolve(false);
      own = slot;

      return Promise.resolve(true);
    },
    takeClosed: async (slots, take) => {
      if (isClosed() || slots.length === 0) return;

      open.clear();
      broadcast({ kind: "asking" });
      await new Promise<void>((answered) => {
        const timer = setTimeout(() => {
          pendingCalls.delete(abort);
          answered();
        }, ROLL_CALL_MS);

        const abort = (): void => {
          clearTimeout(timer);
          answered();
        };

        pendingCalls.add(abort);
      });

      if (isClosed()) return;

      for (const slot of slots) {
        if (isClosed()) return;

        if (!open.has(slot)) take(slot);
      }
    },
    close: () => {
      if (isClosed()) return;
      closed = true;
      own = null;

      for (const abort of pendingCalls) abort();
      pendingCalls.clear();
      channel.removeEventListener("message", onMessage);
      channel.close();
    },
  };
};

/**
 * How this browser tells its open tabs apart: by Web Lock in a secure context, by roll call
 * elsewhere, as on a plain-http address, or not at all without either.
 */
export const browserTabs = (): OpenTabs | null => {
  if ("locks" in navigator) return lockedTabs(navigator.locks);

  if ("BroadcastChannel" in globalThis) return answeringTabs(new BroadcastChannel(LISTENS_KEY));

  return null;
};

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
 * own slot, and a later tab takes the slots `tabs` finds closed. Without storage or a way to tell
 * open tabs, it keeps them only while the tab lives.
 */
export const browserListens = (
  storage: ListedStorage | null,
  tabs: OpenTabs | null,
  person: string,
): ListenStore => {
  if (storage === null) {
    tabs?.close();

    return memoryListens();
  }

  if (tabs === null) return memoryListens();

  const prefix = `${LISTENS_KEY}:${person}:`;
  const own = `${prefix}${randomUuid()}`;

  const read = (key: string): ReadonlyArray<EndedListen> => readListens(readItem(storage, key));

  const write = (key: string, listens: ReadonlyArray<EndedListen>): void => {
    writeItem(storage, key, writeListens(listens));
  };

  const holding = tabs.hold(own);
  // The player keeps only once `takeLeft` settled, which sets this.
  let held = false;
  let closed = false;
  const isClosed = (): boolean => closed;

  return {
    takeLeft: async () => {
      if (isClosed()) return [];
      const acquired = await holding;

      if (isClosed() || !acquired) return [];
      held = true;
      const taken: Array<EndedListen> = [];

      await tabs.takeClosed(
        keysStarting(storage, prefix).filter((key) => key !== own),
        (key) => {
          if (isClosed()) return;
          taken.push(...read(key));
          // Kept in this tab's slot before the closed tab's goes, so a close now loses none.
          write(own, taken);
          writeItem(storage, key, null);
        },
      );

      return isClosed() ? [] : taken;
    },
    keep: (listens) => {
      if (held && !isClosed()) write(own, listens);
    },
    close: () => {
      closed = true;
      held = false;
      tabs.close();
    },
  };
};
