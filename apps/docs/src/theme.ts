/** What a reader can pick: follow the system, or hold light or dark. */
export type ThemeChoice = "auto" | "light" | "dark";

/** Where Starlight keeps the choice: `light`, `dark`, or empty for the system's. */
export const THEME_STORAGE_KEY = "starlight-theme";

/** The choice a stored value stands for. Anything but `light` and `dark` follows the system. */
export const parseThemeChoice = (stored: string | null): ThemeChoice =>
  stored === "light" || stored === "dark" ? stored : "auto";

const AFTER = { auto: "light", light: "dark", dark: "auto" } as const;

/** The choice one press of the theme button moves to. */
export const nextThemeChoice = (choice: ThemeChoice): ThemeChoice => AFTER[choice];
