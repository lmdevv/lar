const RADIO_VIEW_STORAGE_KEY = "lar-music:radio-view";

/** The saved station layout on the Radio page. */
export type RadioView = "list" | "covers";

/** Parses a stored Radio layout value, defaulting to covers view when absent or invalid. */
export const parseRadioView = (stored: string | null): RadioView =>
  stored === "list" ? "list" : "covers";

const browserStorage = (): Storage | null => {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
};

/** Reads the remembered Radio layout synchronously so the first paint matches it. */
export const readRadioView = (
  storage: Pick<Storage, "getItem"> | null = browserStorage(),
): RadioView => {
  if (storage === null) return "covers";

  try {
    return parseRadioView(storage.getItem(RADIO_VIEW_STORAGE_KEY));
  } catch {
    return "covers";
  }
};

/** Persists the Radio layout preference for subsequent visits and reloads. */
export const writeRadioView = (
  view: RadioView,
  storage: Pick<Storage, "setItem"> | null = browserStorage(),
): void => {
  if (storage === null) return;

  try {
    storage.setItem(RADIO_VIEW_STORAGE_KEY, view);
  } catch {
    return;
  }
};
