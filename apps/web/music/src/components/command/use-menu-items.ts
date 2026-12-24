import {
  useBroadcast,
  useRadioLibrary,
  useRadioSession,
  type SavedStation,
} from "@lar-media/player/radio";
import { usePlayer } from "@lar-media/player/react";
import { useNavigate } from "@tanstack/react-router";
import { HeartIcon, ListMusicIcon, PlusIcon, SpeakerIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { usePlayTracks } from "@/components/library/cards";
import { stationsPage } from "@/components/radio/stations";
import { useUi } from "@/components/shell/ui-state";
import { HOTKEYS } from "@/lib/hotkeys";
import { readPages, useAllRows } from "@/lib/pages";
import { useMe, useMusic, useRead } from "@/lib/platform";

import { offeredScreens } from "./catalog";
import type { Destination } from "./catalog";
import { browseItems, radioGenreForQuery, searchItems } from "./items";
import type { DirectoryStation, Item } from "./items";

const SHUFFLE_LIMIT = 2000;

const DIRECTORY_DEBOUNCE_MS = 120;

const EMPTY_SAVED_STATIONS: ReadonlyArray<SavedStation> = [];

const EMPTY_DIRECTORY_STATIONS: ReadonlyArray<DirectoryStation> = [];

/** Radio state fed into the command menu for household members (absent for guests). */
export interface CommandRadioState {
  readonly library: ReturnType<typeof useRadioLibrary>;
  readonly broadcast: ReturnType<typeof useBroadcast>;
  readonly savedStations: ReadonlyArray<SavedStation>;
  readonly recentStations: ReadonlyArray<SavedStation>;
  readonly directoryStations: ReadonlyArray<DirectoryStation>;
  readonly directorySearching: boolean;
}

interface DirectoryMatches {
  readonly query: string;
  readonly rows: ReadonlyArray<DirectoryStation>;
}

/** Search only the directory available to this listener. Local results stay interactive. */
export const useCommandRadio = (query: string): CommandRadioState => {
  const stations = useAllRows(useMusic().radio.list, stationsPage);
  const library = useRadioLibrary(stations);
  const { server } = useRadioSession();
  const broadcast = useBroadcast();
  const [matches, setMatches] = useState<DirectoryMatches | null>(null);
  const enabled = library.canManage && query.length > 0 && query.length <= 200;

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;

    const search = async () => {
      const genre = radioGenreForQuery(query);

      const hits = await Promise.all([
        server.run("radioDirectory.search", { query }).catch(() => []),
        genre !== null ? server.run("radioDirectory.search", { genre }).catch(() => []) : [],
      ]);

      if (!cancelled) setMatches({ query, rows: hits.flat() });
    };

    const timer = window.setTimeout(() => void search(), DIRECTORY_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [enabled, query, server]);

  return {
    library,
    broadcast,
    savedStations: stations ?? EMPTY_SAVED_STATIONS,
    recentStations: library.recent,
    directoryStations:
      enabled && matches?.query === query ? matches.rows : EMPTY_DIRECTORY_STATIONS,
    directorySearching: enabled && matches?.query !== query,
  };
};

/** The menu's rows for the current query. */
export interface MenuItems {
  readonly items: ReadonlyArray<Item>;
  /** Whether library results for the query are still loading. */
  readonly searching: boolean;
  /** Whether a debounced directory lookup is still in flight; never blocks ordinary actions. */
  readonly directorySearching: boolean;
}

/**
 * The menu's rows for a query: recent records and actions while it is empty; unified library,
 * radio, and matching action rows once something is typed.
 *
 * @param query - The trimmed, deferred query.
 * @param onClose - Closes the menu; actions call it before they navigate or open something.
 * @param radio - Radio library and search state for non-guest listeners, or null for guests.
 */
export const useMenuItems = (
  query: string,
  onClose: () => void,
  radio: CommandRadioState | null,
): MenuItems => {
  const player = usePlayer();
  const { openPlayOn, openNewPlaylist, openQueue } = useUi();
  const navigate = useNavigate();
  const music = useMusic();
  const me = useMe();
  const home = useRead(music.library.home, {});
  const playlists = useAllRows(music.playlists.list, (paginationOpts) => ({ paginationOpts }));
  const playTracks = usePlayTracks();
  const results = useRead(music.library.search, query.length === 0 ? "skip" : { query, limit: 6 });
  const role = me?.role ?? "guest";

  const live = player.radio !== null;
  const hasTrack = !live && player.track !== null;

  const actions = useMemo((): ReadonlyArray<Item> => {
    const go = (destination: Destination) => () => {
      onClose();

      if (destination.kind === "account") window.location.assign(destination.href);
      else void navigate({ to: destination.to });
    };

    const quick: Array<Item> = [
      {
        kind: "action",
        id: "shuffle-liked",
        section: "Commands",
        title: "Shuffle liked songs",
        detail: "Play your liked songs in random order",
        icon: HeartIcon,
        label: "Shuffle",
        run: () => {
          onClose();

          const liked = readPages(
            (paginationOpts) => music.likes.list({ paginationOpts }),
            SHUFFLE_LIMIT,
          ).then((tracks) => {
            if (tracks.length === 0) toast("You haven't liked any songs yet.");

            return tracks;
          });

          void playTracks(liked, { shuffle: true });
        },
      },
      {
        kind: "action",
        id: "devices",
        section: "Commands",
        title: "Play on another device…",
        detail: "Move playback to your phone or another browser",
        icon: SpeakerIcon,
        shortcut: HOTKEYS["devices.toggle"].defaultHotkey,
        label: "Choose",
        run: () => {
          onClose();
          openPlayOn();
        },
      },
      {
        kind: "action",
        id: "new-playlist",
        section: "Commands",
        title: "New playlist",
        detail: "Create a playlist, empty or from the queue or liked songs",
        icon: PlusIcon,
        shortcut: HOTKEYS["playlists.new"].defaultHotkey,
        label: "Create",
        run: () => {
          onClose();
          openNewPlaylist();
        },
      },
    ];

    if (hasTrack) {
      quick.push({
        kind: "action",
        id: "open-queue",
        section: "Commands",
        title: "Open the queue",
        detail: "See and change what plays next",
        icon: ListMusicIcon,
        shortcut: HOTKEYS["queue.toggle"].defaultHotkey,
        label: "Open",
        run: () => {
          onClose();
          openQueue();
        },
      });
    }

    const screens = offeredScreens(role).map((screen): Item => ({
      kind: "action",
      id: `go-${screen.name}`,
      section: "Go to",
      title: screen.title,
      detail: `Open ${screen.title}`,
      keywords: screen.name,
      icon: screen.icon,
      shortcut: screen.shortcut === undefined ? undefined : HOTKEYS[screen.shortcut].defaultHotkey,
      label: "Open",
      run: go(screen.destination),
    }));

    return [...(live ? quick.filter((item) => item.id !== "devices") : quick), ...screens];
  }, [
    role,
    navigate,
    onClose,
    hasTrack,
    live,
    playTracks,
    music,
    openPlayOn,
    openNewPlaylist,
    openQueue,
  ]);

  const broadcastStation = radio?.broadcast?.station ?? null;
  const savedStations = radio?.savedStations ?? EMPTY_SAVED_STATIONS;
  const recentStations = radio?.recentStations ?? EMPTY_SAVED_STATIONS;
  const directoryStations = radio?.directoryStations ?? EMPTY_DIRECTORY_STATIONS;

  const items = useMemo(
    (): ReadonlyArray<Item> =>
      query.length === 0
        ? browseItems({
            track: live ? null : player.track,
            broadcast: broadcastStation,
            savedStations,
            recentStations,
            playlists: playlists ?? [],
            recentlyPlayed: home?.recentlyPlayed ?? [],
            actions,
          })
        : searchItems({
            query,
            results,
            playlists: playlists ?? [],
            nowTrack: live ? null : player.track,
            broadcast: broadcastStation,
            savedStations,
            directoryStations,
            actions,
          }),
    [
      query,
      live,
      player.track,
      broadcastStation,
      savedStations,
      recentStations,
      directoryStations,
      playlists,
      home,
      actions,
      results,
    ],
  );

  return {
    items,
    searching: query.length > 0 && results === undefined,
    directorySearching: radio?.directorySearching ?? false,
  };
};
