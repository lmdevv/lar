import type { MediaServer } from "@lar-media/sdk/promise";

const MAX_LOOKUPS = 4;

interface Entry {
  readonly listeners: Set<() => void>;
  image?: string | null;
}

/** Rows and the player share one lookup per station until the last subscriber leaves. */
export const stationArtwork = (server: MediaServer) => {
  const entries = new Map<string, Entry>();
  const waiting = new Set<string>();
  let running = 0;
  let playing: string | null = null;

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

    if (entry.listeners.size === 0) entries.delete(stationuuid);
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

      if (priority === "player") playing = id;
      entry.listeners.add(notify);
      void next();

      return () => {
        if (priority === "player") playing = null;
        entry.listeners.delete(notify);

        if (entry.listeners.size > 0) return;

        if (waiting.delete(id) || entry.image !== undefined) entries.delete(id);
      };
    },
  };
};
