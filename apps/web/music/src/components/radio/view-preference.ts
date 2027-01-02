import { readStorage, writeStorage } from "@lar-media/ui/lib/browser-storage";

const RADIO_VIEW_STORAGE_KEY = "lar-music:radio-view";

/** The saved station layout on the Radio page. */
export type RadioView = "list" | "covers";

/** Parses a stored Radio layout value, defaulting to covers view when absent or invalid. */
export const parseRadioView = (stored: string | null): RadioView =>
  stored === "list" ? "list" : "covers";

/** Reads the remembered Radio layout synchronously so the first paint matches it. */
export const readRadioView = (): RadioView => parseRadioView(readStorage(RADIO_VIEW_STORAGE_KEY));

/** Persists the Radio layout preference for subsequent visits and reloads. */
export const writeRadioView = (view: RadioView): void => writeStorage(RADIO_VIEW_STORAGE_KEY, view);
