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
import { isDesktopNow } from "@/lib/use-media";

import { CLOSED, lyricsToggled, nowPlayingToggled, queueChange, shown } from "./views";
import type { NowPlayingState, NowPlayingView } from "./views";

/**
 * App-wide UI state that several screens open or close.
 */
export interface UiState {
  readonly nowPlaying: NowPlayingView | null;
  readonly setNowPlaying: (view: NowPlayingView | null) => void;
  /** Opens Now Playing on the cover, or closes it from any view. */
  readonly toggleNowPlaying: () => void;
  /** Opens Now Playing on the lyrics, or leaves them for the view they were opened from. */
  readonly toggleLyrics: () => void;
  /** Does what the player's queue button does on the layout shown (see `queueChange`). */
  readonly toggleQueue: () => void;
  /** Opens the queue as the queue button would on the layout shown, never closing it. */
  readonly openQueue: () => void;
  /** The desktop queue panel beside the main column. */
  readonly queueOpen: boolean;
  readonly setQueueOpen: (open: boolean) => void;
  readonly commandOpen: boolean;
  readonly setCommandOpen: (open: boolean) => void;
  /** The surface "Play on" opened on, kept until the user closes it; null while closed. */
  readonly playOn: PlayOnSurface | null;
  /** Opens "Play on" on the surface that fits the layout now. */
  readonly openPlayOn: () => void;
  readonly closePlayOn: () => void;
  /**
   * The player bar's speaker button mounted (so desktop can open "Play on" as its popover) or went
   * away, which closes its open popover.
   */
  readonly setPlayOnPopoverMounted: (mounted: boolean) => void;
  /** The Jam panel: a dialog on desktop, a bottom sheet on phones. */
  readonly jamOpen: boolean;
  readonly setJamOpen: (open: boolean) => void;
  /** Open with the songs a new playlist starts with; null when the dialog is closed. */
  readonly newPlaylist: { readonly trackIds: ReadonlyArray<TrackId> } | null;
  readonly openNewPlaylist: (trackIds?: ReadonlyArray<TrackId>) => void;
  readonly closeNewPlaylist: () => void;
}

const UiContext = createContext<UiState | null>(null);

/** Holds {@link UiState} for the signed-in app. */
export function UiStateProvider({ children }: { readonly children: ReactNode }) {
  const [nowPlayingState, setNowPlayingState] = useState<NowPlayingState>(CLOSED);
  const nowPlaying = nowPlayingState.view;
  const [queueOpen, setQueueOpen] = useState(false);
  const [commandOpen, setCommandOpen] = useState(false);
  const [playOn, setPlayOn] = useState<PlayOnSurface | null>(null);
  const [playOnPopoverMounted, setPopoverMounted] = useState(false);
  const [jamOpen, setJamOpen] = useState(false);
  const [newPlaylist, setNewPlaylist] = useState<UiState["newPlaylist"]>(null);

  const setPlayOnPopoverMounted = useCallback((mounted: boolean) => {
    setPopoverMounted(mounted);

    if (!mounted) setPlayOn((opened) => (opened === "popover" ? null : opened));
  }, []);

  const setNowPlaying = useCallback((view: NowPlayingView | null) => {
    setNowPlayingState((state) => shown(state, view));
  }, []);

  const toggleNowPlaying = useCallback(() => setNowPlayingState(nowPlayingToggled), []);

  const toggleLyrics = useCallback(() => setNowPlayingState(lyricsToggled), []);

  // Now Playing covers the player bar, so opening it closes "Play on" if it is the bar's popover,
  // before the popover could paint over it.
  useLayoutEffect(() => {
    if (nowPlaying !== null) setPlayOn((opened) => (opened === "popover" ? null : opened));
  }, [nowPlaying]);

  const changeQueue = useCallback(
    (toggle: boolean) => {
      const change = queueChange(
        { view: nowPlaying, panelOpen: queueOpen, desktop: isDesktopNow() },
        toggle,
      );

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
        desktop: isDesktopNow(),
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
