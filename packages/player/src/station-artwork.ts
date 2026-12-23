import type { MediaServer } from "@lar-media/sdk/promise";

const MAX_LOOKUPS = 4;

// Keep idle encoded logos bounded in memory across browsing sessions.
const MAX_IDLE_LOGOS = 128;

const MAX_IDLE_BYTES = 8 * 1024 * 1024;

/** How a station image fills a square frame. */
export type StationArtFit = "cover" | "contain" | "emblem";

/**
 * Picks how a station image fills a square frame. Tiny favicons stay centered as a crisp emblem
 * instead of stretching across large cover cards or full-screen Now Playing; wide wordmarks stay
 * unclipped.
 */
export const stationArtFit = (large: boolean, width: number, height: number): StationArtFit => {
  if (!large || width <= 0 || height <= 0) return "cover";
  const longest = Math.max(width, height);
  const shortest = Math.min(width, height);

  if (longest < 96) return "emblem";

  if (longest / shortest > 2.2) return "contain";

  return "cover";
};

interface Entry {
  readonly listeners: Set<() => void>;
  image?: string | null;
}

/** Rows and the player share lookups and recently displayed logos within a session. */
export const stationArtwork = (server: MediaServer) => {
  const entries = new Map<string, Entry>();
  const waiting = new Set<string>();
  const idle = new Map<string, number>();
  let idleBytes = 0;
  let running = 0;
  let playing: string | null = null;

  const retire = (id: string, entry: Entry) => {
    if (waiting.delete(id) || entry.image === null) entries.delete(id);

    if (entry.image == null) return;
    const size = entry.image.length;
    const prior = idle.get(id);

    if (prior !== undefined) idleBytes -= prior;
    idle.set(id, size);
    idleBytes += size;

    while (idle.size > MAX_IDLE_LOGOS || (idleBytes > MAX_IDLE_BYTES && idle.size > 1)) {
      const oldest = idle.entries().next().value;

      if (oldest === undefined) break;
      const [oldestId, oldestSize] = oldest;
      idle.delete(oldestId);
      idleBytes -= oldestSize;
      entries.delete(oldestId);
    }
  };

  const next = async () => {
    if (running >= MAX_LOOKUPS) return;

    const stationuuid =
      playing !== null && waiting.has(playing) ? playing : waiting.values().next().value;

    if (stationuuid === undefined) return;
    const entry = entries.get(stationuuid);

    if (!entry) return;
    waiting.delete(stationuuid);
    running++;
    entry.image = await server.run("radioDirectory.artwork", { stationuuid }).catch(() => null);
    running--;

    if (entry.listeners.size === 0) retire(stationuuid, entry);
    else if (entry.image !== null) {
      for (const notify of entry.listeners) notify();
    }

    void next();
  };

  return {
    read: (id: string) => entries.get(id)?.image ?? null,
    subscribe(id: string, notify: () => void, priority: "row" | "player") {
      let entry = entries.get(id);

      if (!entry) {
        entry = { listeners: new Set() };
        entries.set(id, entry);
        waiting.add(id);
      }

      const prior = idle.get(id);

      if (prior !== undefined) {
        idle.delete(id);
        idleBytes -= prior;
      }

      if (priority === "player") playing = id;
      entry.listeners.add(notify);
      void next();

      return () => {
        if (priority === "player" && playing === id) playing = null;
        entry.listeners.delete(notify);

        if (entry.listeners.size === 0) retire(id, entry);
      };
    },
  };
};
