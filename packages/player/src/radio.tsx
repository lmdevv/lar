import type { MediaCommandResult } from "@lar-media/contracts/media-commands";
import { createMediaServer, type PlatformSdk } from "@lar-media/sdk/promise";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import {
  createContext,
  use,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import type { PlayerStatus } from "./react";
import type { RadioState, RadioStream } from "./playback-controller";
import { radioStream, type RadioDevice, type Station } from "./radio-stream";

export type { RadioDevice, Station } from "./radio-stream";

/** A station visible to this listener, including their own favorite and edit rights. */
export type SavedStation = Awaited<ReturnType<PlatformSdk["music"]["radio"]["get"]>>;

type Results = MediaCommandResult<"radioDirectory.search">;

type Entry = Results[number];

interface Transport {
  readonly status: PlayerStatus;
  readonly radio: RadioState | null;
  readonly tuneRadio: (id: string, keepPaused?: boolean) => boolean;
  readonly returnToQueue: () => void;
  readonly togglePlay: () => Promise<void>;
}

interface Broadcast {
  readonly station: Station;
  readonly title: string | null;
  readonly error: string | null;
}

type Open = (id: RadioState["stationId"]) => RadioStream;

interface Session {
  readonly prime: () => void;
  readonly server: ReturnType<typeof createMediaServer>;
  readonly open: Open;
  readonly select: (station: Station, tune: Transport["tuneRadio"], keepPaused: boolean) => boolean;
  readonly refresh: (station: Station) => void;
  readonly broadcast: Broadcast | null;
}

const Context = createContext<Session | null>(null);

/** Mount once per signed-in player, above navigation and the transport. */
export function RadioProvider({
  base,
  device,
  children,
}: {
  readonly base: string;
  readonly device: RadioDevice;
  readonly children: ReactNode;
}) {
  const platform = usePlatform();
  const [broadcast, setBroadcast] = useState<Broadcast | null>(null);

  const [session] = useState(() => {
    let selected: Station | undefined;
    let connection: ReturnType<typeof radioStream> | undefined;

    const open: Open = (id) => {
      const station = selected;

      if (station?.id !== id) throw new Error("Missing selected station");

      connection = radioStream(platform.music.radio, base, id, station, device, (title, error) =>
        setBroadcast({ station: selected ?? station, title, error }),
      );

      return connection;
    };

    return {
      prime: () => device.prime?.(),
      server: createMediaServer({ url: base, session: platform.session }),
      open,
      refresh: (station: Station) => {
        if (selected?.id !== station.id) return;
        selected = station;
        setBroadcast((current) => (current === null ? null : { ...current, station }));
        connection?.refresh(station);
      },
      select: (station: Station, tune: Transport["tuneRadio"], keepPaused: boolean) => {
        const previous = selected;
        selected = station;

        if (tune(station.id, keepPaused)) {
          setBroadcast({ station, title: null, error: null });

          return true;
        }

        selected = previous;

        return false;
      },
    };
  });

  const value = useMemo(() => ({ ...session, broadcast }), [session, broadcast]);

  return <Context value={value}>{children}</Context>;
}

/** The stable stream factory and current station for this device. */
export const useRadioSession = (): Session => {
  const session = use(Context);

  if (!session) throw new Error("RadioProvider is missing");

  return session;
};

const Player = createContext<Transport | null>(null);

const Current = createContext<() => Transport | null>(() => null);

/** Pending station changes belong to the player even after the library route unmounts. */
export function RadioTransport({
  value,
  children,
}: {
  readonly value: Transport;
  readonly children: ReactNode;
}) {
  const active = useRef<Transport | null>(value);

  useLayoutEffect(() => {
    active.current = value;

    return () => {
      active.current = null;
    };
  }, [value]);

  const read = useMemo(() => () => active.current, []);

  return (
    <Current value={read}>
      <Player value={value}>{children}</Player>
    </Current>
  );
}

/** Live controls and station text, absent once the listener returns to music. */
export const useBroadcast = () => {
  const player = use(Player);
  const { broadcast } = useRadioSession();

  if (!player?.radio || broadcast?.station.id !== player.radio.stationId) return null;

  return {
    ...broadcast,
    error: player.radio.status === "error" ? (broadcast.error ?? "Can’t play this station.") : null,
    status: player.radio.status,
    toggle: player.togglePlay,
    leave: player.returnToQueue,
  };
};

/** Directory and station commands shared by both clients. Each client pages its own list. */
export const useRadioLibrary = () => {
  const platform = usePlatform();
  const { server, select, refresh, broadcast, prime } = useRadioSession();
  const current = use(Current);
  const player = use(Player);
  const me = usePlatformQuery(platform.core.auth.sessions.current);
  const userId = me.status === "success" ? me.data.userId : undefined;

  const restrictions = usePlatformQuery(
    platform.core.restrictions.get,
    ...(userId === undefined ? (["skip"] as const) : ([{ userId }] as const)),
  );

  const canManage =
    me.status === "success" &&
    me.data.role !== "guest" &&
    me.data.scopes.includes("music:edit") &&
    restrictions.status === "success" &&
    restrictions.data === null;

  const api = platform.music.radio;
  const recent = usePlatformQuery(api.recent);
  const [results, setResults] = useState<Results | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);

  const run = async (message: string, action: () => Promise<void>) => {
    if (pending.current) return false;
    pending.current = true;
    setBusy(true);
    setError(null);

    try {
      await action();

      return true;
    } catch {
      setError(message);

      return false;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  const tune = (station: Station | SavedStation, keepPaused = false) => {
    const active = current();

    const accepted =
      active !== null &&
      select(
        { ...station, preview: "preview" in station && station.preview },
        active.tuneRadio,
        keepPaused,
      );

    setError(accepted ? null : "Leave the Jam or switch playback to this device to listen.");
  };

  const directory = (entry: Entry, preview: boolean) =>
    run(preview ? "Couldn’t preview this station." : "Couldn’t save this station.", async () => {
      const { stationuuid, name } = entry;

      const savingPreview =
        broadcast?.station.preview === true &&
        broadcast.station.id === player?.radio?.stationId &&
        broadcast.station.stationuuid === stationuuid;

      if (preview || savingPreview) prime();

      const { stationId: id } = await server.run(
        preview ? "radioDirectory.preview" : "radioDirectory.save",
        { stationuuid },
      );

      const active = current();

      if (active === null || active.radio?.stationId !== player?.radio?.stationId) return;

      if (preview && player?.status !== "paused" && active.status === "paused") return;

      if (preview || savingPreview)
        tune({ id, stationuuid, name, artUrl: null, preview }, savingPreview && !preview);
    });

  return {
    userId,
    canManage,
    busy,
    error,
    results,
    tune,
    recent: recent.status === "success" ? recent.data : [],
    search: (query: string) =>
      run("Radio Browser is unavailable. Try again later.", async () => {
        setResults(null);
        setResults(
          await server.run("radioDirectory.search", query.trim() ? { query: query.trim() } : {}),
        );
      }),
    preview: (entry: Entry) => directory(entry, true),
    save: (entry: Entry) => directory(entry, false),
    favorite: (station: SavedStation) =>
      run("Couldn’t update favorites.", async () => {
        await api.favorite({ stationId: station.id, favorite: !station.favorite });
      }),
    remove: (station: SavedStation) =>
      run("Couldn’t remove this station.", async () => {
        await api.remove({ stationId: station.id });

        const active = current();

        if (active?.radio?.stationId === station.id) active.returnToQueue();
      }),
    share: (station: SavedStation, access: "private" | "view" | "edit") =>
      run("Couldn’t change household access.", async () => {
        await api.share({ stationId: station.id, access });
      }),
    submit: (station: SavedStation | null, name: string, url: string, artwork?: string | null) =>
      run("Couldn’t save. Check the name, HTTP or HTTPS address and artwork.", async () => {
        const value = url.trim();

        if (station === null) {
          const args = { name: name.trim(), url: value };
          await api.create(artwork == null ? args : { ...args, artwork });
        } else {
          const args = { stationId: station.id, name: name.trim() };
          const change = value === "" ? args : { ...args, url: value, stationuuid: null };

          if (value && current()?.radio?.stationId === station.id) prime();
          await api.update(artwork === undefined ? change : { ...change, artwork });

          if (current()?.radio?.stationId !== station.id) return;

          const updated = {
            ...station,
            name: args.name,
            preview: false,
            artUrl: artwork === undefined ? station.artUrl : artwork,
          };

          if (value) tune({ ...updated, stationuuid: null }, true);
          else refresh(updated);
        }
      }),
  };
};
