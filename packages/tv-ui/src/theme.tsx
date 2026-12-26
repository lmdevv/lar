/**
 * Colour tokens shared across Lar's 10-foot TV apps. Each product passes its own palette, so focus
 * components and onboarding screens match the product's brand.
 */
import { createContext, useContext } from "react";
import type { ReactNode } from "react";

/** The fills of a cube's three visible faces. */
export interface CubeFaces {
  readonly top: string;
  readonly left: string;
  readonly right: string;
}

/** Palette tokens for a Lar TV app. */
export interface TvTheme {
  /** The product whose mark the shared screens draw. */
  readonly product: "movies" | "music";
  readonly bg: string;
  /** The ground an artwork without an image sits on. */
  readonly surface: string;
  readonly hairline: string;
  readonly text: string;
  readonly textMuted: string;
  readonly textSubtle: string;
  /** Marks progress, the playing item, and lit cubes. Focus is always white. */
  readonly accent: string;
  readonly danger: string;
  /** The product's cube, from `brand/`. */
  readonly cube: CubeFaces;
}

/** The fill of a focused control. */
export const FOCUS_FILL = "#ffffff";

/** Text and icons on a focused control. */
export const FOCUS_INK = "#0b0b0d";

/** Secondary text on a focused control. */
export const FOCUS_INK_MUTED = "rgba(11,11,13,0.64)";

/** What a focused row turns, light enough to find and dim enough for a dark room. */
export const FOCUS_WASH = "rgba(255,255,255,0.18)";

/** The faces of an unlit cube. */
export const STONE_FACES: CubeFaces = { top: "#4a4b54", left: "#35363d", right: "#25262c" };

const PERSON_FACES: ReadonlyArray<CubeFaces> = [
  { top: "#ffc45a", left: "#e0901a", right: "#8f5510" },
  { top: "#6fa8ff", left: "#2f6be0", right: "#1a3f8f" },
  { top: "#b48cff", left: "#7c4de0", right: "#4a2a91" },
  { top: "#5fe0d0", left: "#149e90", right: "#0b5f57" },
  { top: "#ff9a76", left: "#e2592c", right: "#8c3214" },
  { top: "#c3e86f", left: "#86b323", right: "#4d6b10" },
];

/** The colours of a person's cube, which their name fixes, so they match on every screen. */
export const personFaces = (name: string): CubeFaces => {
  const hash = Array.from(name).reduce(
    (total, letter) => (total * 39 + (letter.codePointAt(0) ?? 0)) % 9973,
    0,
  );

  return PERSON_FACES[hash % PERSON_FACES.length] ?? STONE_FACES;
};

/** Dark cinema palette for Lar Movies on Apple TV. */
export const MOVIES_TV_THEME: TvTheme = {
  product: "movies",
  bg: "#050506",
  surface: "#17171b",
  hairline: "rgba(255,255,255,0.14)",
  text: "#ffffff",
  textMuted: "rgba(255,255,255,0.74)",
  textSubtle: "rgba(255,255,255,0.64)",
  accent: "#e50914",
  danger: "#ff6b6b",
  cube: { top: "#ff5a6e", left: "#e11d48", right: "#8f1232" },
};

/** Dark living-room palette for Lar Music on Apple TV. */
export const MUSIC_TV_THEME: TvTheme = {
  product: "music",
  bg: "#0a0a0c",
  surface: "#1a1a1f",
  hairline: "rgba(255,255,255,0.14)",
  text: "#ffffff",
  textMuted: "rgba(255,255,255,0.74)",
  textSubtle: "rgba(255,255,255,0.64)",
  accent: "#1ed760",
  danger: "#ff6369",
  cube: { top: "#4be38a", left: "#16a34a", right: "#0c6a31" },
};

const TvThemeContext = createContext<TvTheme>(MOVIES_TV_THEME);

/** Props for `TvThemeProvider`. */
export interface TvThemeProviderProps {
  readonly theme: TvTheme;
  readonly children: ReactNode;
}

/** Provides `theme` to every `@lar-media/tv-ui` component below. */
export function TvThemeProvider({ theme, children }: TvThemeProviderProps) {
  return <TvThemeContext.Provider value={theme}>{children}</TvThemeContext.Provider>;
}

/** Reads the active TV palette. */
export const useTvTheme = (): TvTheme => useContext(TvThemeContext);
