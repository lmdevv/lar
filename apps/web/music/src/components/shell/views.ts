/**
 * Which full-screen Now Playing view is open, if any: `player` is the cover on desktop and the full
 * player on phones, `queue` adds the queue, and `lyrics` the playing song's lyrics.
 */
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

/** What the queue key or command changes: Now Playing's view, or the desktop queue panel. */
export type QueueChange =
  | { readonly kind: "view"; readonly view: NowPlayingView }
  | { readonly kind: "panel"; readonly open: boolean };

/**
 * What the player's queue button does on the layout shown: inside Now Playing it switches to its
 * queue and back to the cover, on a desktop it opens and closes the panel beside the page, and on
 * a phone, which has no panel, it opens Now Playing on the queue. `toggle: false` only opens it,
 * as a command named "Open the queue" does.
 */
export const queueChange = (
  {
    view,
    panelOpen,
    desktop,
  }: {
    readonly view: NowPlayingView | null;
    readonly panelOpen: boolean;
    readonly desktop: boolean;
  },
  toggle: boolean,
): QueueChange => {
  if (view !== null) {
    return { kind: "view", view: toggle && view === "queue" ? "player" : "queue" };
  }

  if (desktop) return { kind: "panel", open: toggle ? !panelOpen : true };

  return { kind: "view", view: "queue" };
};
