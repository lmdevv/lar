import type { MediaServer } from "@lar-media/sdk/promise";

const MAX_LOOKUPS = 4;

// At most 4 MiB of encoded artwork at the command's 32 KiB limit per logo.
const MAX_IDLE_LOGOS = 128;

interface Entry {
  readonly listeners: Set<() => void>;
  image?: string | null;
}

/** Rows and the player share lookups and recently displayed logos within a session. */
export const stationArtwork = (server: MediaServer) => {
  const entries = new Map<string, Entry>();
  const waiting = new Set<string>();
  const idle = new Set<string>();
  let running = 0;
  let playing: string | null = null;

  const retire = (id: string, entry: Entry) => {
    if (waiting.delete(id) || entry.image === null) entries.delete(id);

    if (entry.image == null) return;
    idle.add(id);
    const oldest = idle.values().next().value;

    if (idle.size > MAX_IDLE_LOGOS && oldest !== undefined) {
      idle.delete(oldest);
      entries.delete(oldest);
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

      idle.delete(id);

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
