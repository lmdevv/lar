export type PlayOnSurface = "popover" | "dialog";

export interface PlayOnLayout {
  readonly popoverMounted: boolean;
  readonly nowPlayingOpen: boolean;
}

export const chooseSurface = ({ popoverMounted, nowPlayingOpen }: PlayOnLayout): PlayOnSurface =>
  popoverMounted && !nowPlayingOpen ? "popover" : "dialog";
