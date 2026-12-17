import { useSyncExternalStore } from "react";

const SIDEBAR_INLINE = "(min-width: 768px)";

const subscribe = (onChange: () => void): (() => void) => {
  const query = window.matchMedia(SIDEBAR_INLINE);
  query.addEventListener("change", onChange);

  return () => query.removeEventListener("change", onChange);
};

export const isSidebarInlineNow = (): boolean => window.matchMedia(SIDEBAR_INLINE).matches;

export const useSidebarInline = (): boolean => useSyncExternalStore(subscribe, isSidebarInlineNow);
