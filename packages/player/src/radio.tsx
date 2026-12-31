import type { MediaCommandResult } from "@lar-media/contracts/media-commands";
import { createMediaServer, type PlatformSdk } from "@lar-media/sdk/promise";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import {
  createContext,
  use,
  useCallback,
  useLayoutEffect,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import type { PlayerStatus } from "./react";
import type { RadioState, RadioStream } from "./playback-controller";
import { radioStream, type RadioDevice, type Station } from "./radio-stream";
import { stationArtFit, stationArtwork } from "./station-artwork";

export { stationArtFit };

export type { RadioDevice, Station } from "./radio-stream";

/** A station visible to this listener, including their own favorite and edit rights. */
export type SavedStation = Awaited<ReturnType<PlatformSdk["music"]["radio"]["get"]>>;

type Results = MediaCommandResult<"radioDirectory.search">;

type Entry = Results[number];

interface Transport {
  readonly onListenerAction: (callback: () => void) => () => void;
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
  readonly pendingSaves: ReadonlyMap<string, string>;
  readonly saved: (uuid: string, id: string) => void;
  readonly reconcile: (ids: ReadonlySet<string>) => void;
  readonly busy: boolean;
  readonly mutate: (action: () => Promise<void>) => Promise<boolean>;
  readonly prime: () => void;
  readonly server: ReturnType<typeof createMediaServer>;
  readonly open: Open;
  readonly artwork: ReturnType<typeof stationArtwork>;
  readonly follow: (station: Station) => (() => void) | undefined;
  readonly select: (station: Station, tune: Transport["tuneRadio"], keepPaused: boolean) => boolean;
  readonly edit: (id: string, name: string, artwork?: string | null) => void;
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
  const [pendingSaves, setPendingSaves] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [busy, setBusy] = useState(false);
  const [broadcast, setBroadcast] = useState<Broadcast | null>(null);

  const [session] = useState(() => {
    let pending = false;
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

    const server = createMediaServer({ url: base, session: platform.session });
    const artwork = stationArtwork(server);

    const refresh = (station: Station) => {
      if (selected?.id !== station.id) return;
      selected = station;
      setBroadcast((current) => (current === null ? null : { ...current, station }));
      connection?.refresh(station);
    };

    return {
      // The HTTP response can precede the live library update.
      saved: (uuid: string, id: string) => setPendingSaves((prior) => new Map(prior).set(uuid, id)),
      reconcile: (ids: ReadonlySet<string>) =>
        setPendingSaves((prior) => {
          const next = new Map(prior);

          for (const [uuid, id] of prior) if (ids.has(id)) next.delete(uuid);

          return next.size === prior.size ? prior : next;
        }),
      // Search and Now Playing can both save the same preview before either has rendered.
      mutate: async (action: () => Promise<void>) => {
        if (pending) return false;
        pending = true;
        setBusy(true);

        try {
          await action();

          return true;
        } finally {
          pending = false;
          setBusy(false);
        }
      },
      prime: () => device.prime?.(),
      server,
      artwork,
      open,
      edit: (id: string, name: string, custom?: string | null) => {
        if (selected?.id !== id) return;

        const logo = selected.stationuuid === null ? null : artwork.read(selected.stationuuid);
        refresh({
          ...selected,
          name,
          artUrl: custom === undefined ? selected.artUrl : (custom ?? logo),
        });
      },
      follow: (station: Station) => {
        const id = station.stationuuid;

        if (id === null || station.artUrl !== null) return undefined;

        const update = () => {
          const artUrl = artwork.read(id);

          if (artUrl !== null && selected === station) refresh({ ...station, artUrl });
        };

        const stop = artwork.subscribe(id, update, "player");
        update();

        return stop;
      },
      select: (source: Station, tune: Transport["tuneRadio"], keepPaused: boolean) => {
        const previous = selected;
        const id = source.stationuuid;

        const preview =
          previous?.preview === true && previous.stationuuid === id ? previous.artUrl : null;

        const logo = id === null ? null : (artwork.read(id) ?? preview);
        const station = { ...source, artUrl: source.artUrl ?? logo };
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

  const value = useMemo(
    () => ({ ...session, broadcast, busy, pendingSaves }),
    [session, broadcast, busy, pendingSaves],
  );

  return <Context value={value}>{children}</Context>;
}

/** The stable stream factory and current station for this device. */
export const useRadioSession = (): Session => {
  const session = use(Context);

  if (!session) throw new Error("RadioProvider is missing");

  return session;
};

/** The listener's own image takes precedence. Directory artwork only comes from Lar. */
export const useStationArtwork = (
  stationuuid: string | null,
  artUrl: string | null,
): string | null => {
  const { artwork } = useRadioSession();
  const id = artUrl === null ? stationuuid : null;

  const subscribe = useCallback(
    (notify: () => void) => (id === null ? () => {} : artwork.subscribe(id, notify, "row")),
    [id, artwork],
  );

  const read = () => (id === null ? artUrl : artwork.read(id));

  return useSyncExternalStore(subscribe, read, read);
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
  const { broadcast, follow } = useRadioSession();
  const station = broadcast?.station.id === value.radio?.stationId ? broadcast?.station : undefined;

  useEffect(() => station && follow(station), [station, follow]);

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
    stationId: player.radio.stationId,
    error: player.radio.status === "error" ? (broadcast.error ?? "Can’t play this station.") : null,
    status: player.radio.status,
    canPause: player.radio.status !== "paused" && player.radio.status !== "error",
    toggle: player.togglePlay,
    leave: player.returnToQueue,
  };
};

const useDirectorySearch = (server: Session["server"]) => {
  const [state, setState] = useState<Results | "searching" | "failed" | null>(null);
  const latest = useRef(0);

  const search = useCallback(
    async (query: string, genre?: string) => {
      const request = ++latest.current;
      setState("searching");

      try {
        const terms = query.trim() ? { query: query.trim() } : {};

        const args =
          genre !== undefined && genre.trim() ? { ...terms, genre: genre.trim() } : terms;

        const results = await server.run("radioDirectory.search", args);

        if (request !== latest.current) return false;
        setState(results);

        return true;
      } catch {
        if (request === latest.current) setState("failed");

        return false;
      }
    },
    [server],
  );

  return {
    search,
    searching: state === "searching",
    searchError: state === "failed" ? "Radio Browser is unavailable. Try again later." : null,
    results: state === "failed" || state === "searching" ? null : state,
  };
};

/** Directory searches belong to each screen. A station change keeps running across navigation. */
export const useRadioLibrary = (stations?: ReadonlyArray<Pick<SavedStation, "id">> | null) => {
  const platform = usePlatform();

  const { server, select, edit, broadcast, prime, busy, mutate, pendingSaves, saved, reconcile } =
    useRadioSession();

  useEffect(() => {
    if (stations && pendingSaves.size) reconcile(new Set(stations.map((station) => station.id)));
  }, [stations, pendingSaves, reconcile]);

  const search = useDirectorySearch(server);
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
  const [error, setError] = useState<string | null>(null);

  const run = async (message: string, action: () => Promise<void>) => {
    setError(null);

    try {
      return await mutate(action);
    } catch {
      setError(message);

      return false;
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

  const directory = (entry: Pick<Entry, "stationuuid" | "name">, preview: boolean) =>
    run(preview ? "Couldn’t preview this station." : "Couldn’t save this station.", async () => {
      const { stationuuid, name } = entry;

      const savingPreview =
        broadcast?.station.preview === true &&
        broadcast.station.id === player?.radio?.stationId &&
        broadcast.station.stationuuid === stationuuid;

      if (preview || savingPreview) prime();

      const request = { superseded: false };

      const stop = preview
        ? player?.onListenerAction(() => {
            request.superseded = true;
          })
        : undefined;

      try {
        const { stationId: id } = await server.run(
          preview ? "radioDirectory.preview" : "radioDirectory.save",
          { stationuuid },
        );

        if (!preview) saved(stationuuid, id);
        const active = current();

        if (
          request.superseded ||
          active === null ||
          active.radio?.stationId !== player?.radio?.stationId
        )
          return;

        if (preview && player?.status !== "paused" && active.status === "paused") return;

        if (preview || savingPreview)
          tune({ id, stationuuid, name, artUrl: null, preview }, savingPreview && !preview);
      } finally {
        stop?.();
      }
    });

  return {
    userId,
    canManage,
    busy,
    error,
    ...search,
    tune,
    recent: recent.status === "success" ? recent.data : [],
    savePreview: () => {
      const station = broadcast?.station;

      if (
        station?.preview !== true ||
        station.id !== current()?.radio?.stationId ||
        station.stationuuid === null
      )
        return Promise.resolve(false);

      return directory({ stationuuid: station.stationuuid, name: station.name }, false);
    },
    preview: (entry: Entry) => directory(entry, true),
    pendingSaves,
    save: (entry: Entry) =>
      pendingSaves.has(entry.stationuuid) ? Promise.resolve(false) : directory(entry, false),
    favorite: (station: SavedStation) =>
      run("Couldn’t update favorites.", async () => {
        await api.favorite({ stationId: station.id, favorite: !station.favorite });
      }),
    remove: (station: SavedStation) =>
      run("Couldn’t remove this station.", async () => {
        await api.remove({ stationId: station.id });
        reconcile(new Set([station.id]));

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

          if (!value) {
            edit(station.id, args.name, artwork);

            return;
          }

          tune(
            {
              ...station,
              stationuuid: null,
              name: args.name,
              artUrl: artwork === undefined ? station.artUrl : artwork,
            },
            true,
          );
        }
      }),
  };
};
