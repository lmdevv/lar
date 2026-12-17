export type NowPlayingView = "player" | "queue" | "lyrics";

/** Now Playing's view, and the one it showed before its lyrics, which leaving them returns to. */
export interface NowPlayingState {
  readonly view: NowPlayingView | null;
  readonly beforeLyrics: NowPlayingView | null;
}

/** Now Playing closed. */
export const CLOSED: NowPlayingState = { view: null, beforeLyrics: null };

/** `view` shown, remembering the view the lyrics were opened from. */
export const shown = (state: NowPlayingState, view: NowPlayingView | null): NowPlayingState => ({
  view,
  beforeLyrics: view === "lyrics" && state.view !== "lyrics" ? state.view : state.beforeLyrics,
});

/** The Now Playing key: open it on the cover, or close it from any view. */
export const nowPlayingToggled = (state: NowPlayingState): NowPlayingState =>
  shown(state, state.view === null ? "player" : null);

/**
 * The lyrics key: open Now Playing on the lyrics, or leave them for the view they were opened from,
 * which closes Now Playing when they were opened with it.
 */
export const lyricsToggled = (state: NowPlayingState): NowPlayingState =>
  shown(state, state.view === "lyrics" ? state.beforeLyrics : "lyrics");

export type QueueChange =
  | { readonly kind: "view"; readonly view: NowPlayingView }
  | { readonly kind: "panel"; readonly open: boolean };

export const queueChange = (
  {
    view,
    panelOpen,
  }: {
    readonly view: NowPlayingView | null;
    readonly panelOpen: boolean;
  },
  toggle: boolean,
): QueueChange => {
  if (view !== null) {
    return { kind: "view", view: toggle && view === "queue" ? "player" : "queue" };
  }

  return { kind: "panel", open: toggle ? !panelOpen : true };
};
