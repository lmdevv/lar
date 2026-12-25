import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";

import { chooseSurface } from "@/components/player/play-on";
import type { PlayOnSurface } from "@/components/player/play-on";
import type { TrackId } from "@/lib/models";
import { isSidebarInlineNow } from "@/lib/use-media";

import { CLOSED, lyricsToggled, nowPlayingToggled, queueChange, shown } from "./views";
import type { NowPlayingState, NowPlayingView } from "./views";

const SIDEBAR_STORAGE_KEY = "lar-music:sidebar";

const readSidebarOpen = (): boolean => {
  try {
    return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) !== "collapsed";
  } catch {
    return true;
  }
};

const writeSidebarOpen = (open: boolean): void => {
  try {
    window.localStorage.setItem(SIDEBAR_STORAGE_KEY, open ? "expanded" : "collapsed");
  } catch {
    return;
  }
};

export interface UiState {
  readonly nowPlaying: NowPlayingView | null;
  readonly setNowPlaying: (view: NowPlayingView | null) => void;
  readonly toggleNowPlaying: () => void;
  readonly toggleLyrics: () => void;
  readonly toggleQueue: () => void;
  readonly openQueue: () => void;
  readonly queueOpen: boolean;
  readonly setQueueOpen: (open: boolean) => void;
  readonly sidebarOpen: boolean;
  readonly sidebarDrawerOpen: boolean;
  readonly setSidebarDrawerOpen: (open: boolean) => void;
  readonly toggleSidebar: () => void;
  readonly commandOpen: boolean;
  readonly setCommandOpen: (open: boolean) => void;
  readonly playOn: PlayOnSurface | null;
  readonly openPlayOn: () => void;
  readonly closePlayOn: () => void;
  readonly setPlayOnPopoverMounted: (mounted: boolean) => void;
  readonly jamOpen: boolean;
  readonly setJamOpen: (open: boolean) => void;
  readonly newPlaylist: { readonly trackIds: ReadonlyArray<TrackId> } | null;
  readonly openNewPlaylist: (trackIds?: ReadonlyArray<TrackId>) => void;
  readonly closeNewPlaylist: () => void;
}

const UiContext = createContext<UiState | null>(null);

export function UiStateProvider({ children }: { readonly children: ReactNode }) {
  const [nowPlayingState, setNowPlayingState] = useState<NowPlayingState>(CLOSED);
  const nowPlaying = nowPlayingState.view;
  const [queueOpen, setQueueOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(readSidebarOpen);
  const [sidebarDrawerOpen, setSidebarDrawerOpen] = useState(false);
  const [commandOpen, setCommandOpen] = useState(false);
  const [playOn, setPlayOn] = useState<PlayOnSurface | null>(null);
  const [playOnPopoverMounted, setPlayOnPopoverMounted] = useState(false);
  const [jamOpen, setJamOpenState] = useState(false);
  const [newPlaylist, setNewPlaylist] = useState<UiState["newPlaylist"]>(null);

  const setJamOpen = useCallback((open: boolean) => {
    if (open) setPlayOn(null);
    setJamOpenState(open);
  }, []);

  const toggleSidebar = useCallback(() => {
    if (isSidebarInlineNow()) {
      setSidebarOpen((open) => {
        const next = !open;
        writeSidebarOpen(next);

        return next;
      });
    } else {
      setSidebarDrawerOpen((open) => !open);
    }
  }, []);

  const setNowPlaying = useCallback((view: NowPlayingView | null) => {
    setNowPlayingState((state) => shown(state, view));
  }, []);

  const toggleNowPlaying = useCallback(() => setNowPlayingState(nowPlayingToggled), []);

  const toggleLyrics = useCallback(() => setNowPlayingState(lyricsToggled), []);

  // Close the bar's popover before paint when Now Playing covers the bar or the trigger unmounts.
  useLayoutEffect(() => {
    if (nowPlaying !== null || !playOnPopoverMounted) {
      setPlayOn((opened) => (opened === "popover" ? null : opened));
    }
  }, [nowPlaying, playOnPopoverMounted]);

  const changeQueue = useCallback(
    (toggle: boolean) => {
      const change = queueChange({ view: nowPlaying, panelOpen: queueOpen }, toggle);

      if (change.kind === "panel") setQueueOpen(change.open);
      else setNowPlaying(change.view);
    },
    [nowPlaying, queueOpen, setNowPlaying],
  );

  const toggleQueue = useCallback(() => changeQueue(true), [changeQueue]);

  const openQueue = useCallback(() => changeQueue(false), [changeQueue]);

  const surface = useRef({ playOnPopoverMounted, nowPlayingOpen: nowPlaying !== null });

  useLayoutEffect(() => {
    surface.current = { playOnPopoverMounted, nowPlayingOpen: nowPlaying !== null };
  }, [playOnPopoverMounted, nowPlaying]);

  const openPlayOn = useCallback(() => {
    setPlayOn(
      chooseSurface({
        popoverMounted: surface.current.playOnPopoverMounted,
        nowPlayingOpen: surface.current.nowPlayingOpen,
      }),
    );
  }, []);

  const closePlayOn = useCallback(() => setPlayOn(null), []);

  const openNewPlaylist = useCallback(
    (trackIds: ReadonlyArray<TrackId> = []) => setNewPlaylist({ trackIds }),
    [],
  );

  const closeNewPlaylist = useCallback(() => setNewPlaylist(null), []);

  const value = useMemo(
    (): UiState => ({
      nowPlaying,
      setNowPlaying,
      toggleNowPlaying,
      toggleLyrics,
      toggleQueue,
      openQueue,
      queueOpen,
      setQueueOpen,
      sidebarOpen,
      sidebarDrawerOpen,
      setSidebarDrawerOpen,
      toggleSidebar,
      commandOpen,
      setCommandOpen,
      playOn,
      openPlayOn,
      closePlayOn,
      setPlayOnPopoverMounted,
      jamOpen,
      setJamOpen,
      newPlaylist,
      openNewPlaylist,
      closeNewPlaylist,
    }),
    [
      nowPlaying,
      queueOpen,
      sidebarOpen,
      sidebarDrawerOpen,
      toggleSidebar,
      commandOpen,
      playOn,
      openPlayOn,
      closePlayOn,
      setPlayOnPopoverMounted,
      setNowPlaying,
      toggleNowPlaying,
      toggleLyrics,
      toggleQueue,
      openQueue,
      jamOpen,
      setJamOpen,
      newPlaylist,
      openNewPlaylist,
      closeNewPlaylist,
    ],
  );

  return <UiContext.Provider value={value}>{children}</UiContext.Provider>;
}

/** The app-wide {@link UiState}. Must be inside `UiStateProvider`. */
export const useUi = (): UiState => {
  const state = useContext(UiContext);

  if (state === null) throw new Error("useUi must be used inside UiStateProvider");

  return state;
};

/**
 * Whether the full-screen Now Playing is open, which covers the page. False on a guest's page,
 * which sits outside `UiStateProvider` and has no Now Playing, so shared components can ask.
 */
export const useNowPlayingOpen = (): boolean =>
  (useContext(UiContext)?.nowPlaying ?? null) !== null;
