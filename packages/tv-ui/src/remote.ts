/**
 * Siri Remote and D-pad event normalization for Lar's TV apps.
 */
import { useEffect, useRef } from "react";
import { BackHandler, TVEventControl, useTVEventHandler } from "react-native";

import { parseTvEventType } from "./remote-events";
import type { TvRemoteEvent } from "./remote-events";

export { parseTvEventType };

export type { TvRemoteEvent };

/** Callbacks for remote events; omit any event that should keep default focus navigation. */
export interface TvRemoteHandlers {
  readonly enabled?: boolean;
  readonly onPlayPause?: () => void;
  readonly onSelect?: () => void;
  readonly onMenu?: () => void;
  readonly onLeft?: () => void;
  readonly onRight?: () => void;
  readonly onUp?: () => void;
  readonly onDown?: () => void;
}

/** Dispatches normalized Siri Remote events to `handlers`. */
export const useTvRemote = (handlers: TvRemoteHandlers): void => {
  useTVEventHandler((event) => {
    if (handlers.enabled === false) return;

    const kind = parseTvEventType(event.eventType);

    if (kind === null) return;

    switch (kind) {
      case "playPause":
        handlers.onPlayPause?.();

        return;
      case "select":
        handlers.onSelect?.();

        return;
      case "menu":
        handlers.onMenu?.();

        return;
      case "left":
        handlers.onLeft?.();

        return;
      case "right":
        handlers.onRight?.();

        return;
      case "up":
        handlers.onUp?.();

        return;
      case "down":
        handlers.onDown?.();

        return;
    }
  });
};

/**
 * Runs `onBack` when Menu is pressed, for a step inside a screen that has nothing to pop. While
 * `onBack` is null, Menu keeps the system's behavior.
 */
export const useMenuBack = (onBack: (() => void) | null): void => {
  const latest = useRef(onBack);
  const active = onBack !== null;

  useEffect(() => {
    latest.current = onBack;
  });

  useEffect(() => {
    if (!active) return undefined;

    TVEventControl.enableTVMenuKey();

    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      latest.current?.();

      return true;
    });

    return () => {
      subscription.remove();
      TVEventControl.disableTVMenuKey();
    };
  }, [active]);
};
