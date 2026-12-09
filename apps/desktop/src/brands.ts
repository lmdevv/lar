import { DESKTOP_APPS } from "@lar-media/ui/lib/desktop-app";
import type { DesktopApp } from "@lar-media/ui/lib/desktop-app";

/** Which desktop app: Lar Movies or Lar Music. */
export type AppId = DesktopApp;

/**
 * How an app's pages look before and while its web client paints: always dark, or light and dark
 * with the system, as its web client does. The colours are the web client's page backgrounds, so
 * the window never flashes another colour while the page loads.
 */
export type Theme =
  | { readonly kind: "dark"; readonly background: string }
  | { readonly kind: "system"; readonly light: string; readonly dark: string };

/** One desktop app: its names, the web client it loads, and how its window behaves. */
export interface Brand {
  readonly id: AppId;
  /** The app's name, such as `Lar Movies`, which also names its folder of saved data. */
  readonly name: string;
  /** One line about the app, which installers and package managers show. */
  readonly description: string;
  /** Where the server serves the app's web client, such as `/movies/`. */
  readonly path: string;
  /** The app id on macOS and Windows; the iOS apps own the same id without `.desktop`. */
  readonly bundleId: string;
  /** The executable's file name on Linux and Windows, such as `lar-movies`. */
  readonly executableName: string;
  readonly theme: Theme;
  /**
   * Closing the window on macOS hides it, so music keeps playing; otherwise it closes, which
   * stops a video.
   */
  readonly hidesOnClose: boolean;
}

/** Every desktop app, by id. */
export const BRANDS: Readonly<Record<AppId, Brand>> = {
  movies: {
    id: "movies",
    name: DESKTOP_APPS.movies.name,
    description: "Your movies and shows, streamed from your own Lar server",
    path: "/movies/",
    bundleId: "dev.lmdevv.lar.movies.desktop",
    executableName: "lar-movies",
    theme: { kind: "dark", background: "#000000" },
    hidesOnClose: false,
  },
  music: {
    id: "music",
    name: DESKTOP_APPS.music.name,
    description: "Your own music library, streamed from your Lar server",
    path: "/music/",
    bundleId: "dev.lmdevv.lar.music.desktop",
    executableName: "lar-music",
    theme: { kind: "system", light: "#ffffff", dark: "#121212" },
    hidesOnClose: true,
  },
};

/** The app ids, in a stable order. */
export const APP_IDS: ReadonlyArray<AppId> = ["movies", "music"];

/** The background a window starts with in `theme`, given whether the system is in dark mode. */
export const backgroundOf = (theme: Theme, systemDark: boolean): string => {
  if (theme.kind === "dark") return theme.background;

  return systemDark ? theme.dark : theme.light;
};

/** Reads an app id from text, such as a command-line argument; null for anything else. */
export const parseAppId = (text: string): AppId | null => APP_IDS.find((id) => id === text) ?? null;
