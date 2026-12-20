import { useCallback, useEffect, useRef } from "react";

/** Browser Fullscreen API boundary scoped to `document.documentElement` so portals stay visible. */
export interface FullscreenHost {
  readonly isEnabled: () => boolean;
  readonly hasFullscreen: () => boolean;
  readonly isRootFullscreen: () => boolean;
  readonly request: () => Promise<void>;
  readonly exit: () => Promise<void>;
  readonly subscribe: (listener: () => void) => () => void;
}

/** Tracks browser fullscreen ownership so exiting or unmounting releases only what radio entered. */
export interface RadioFullscreenController {
  readonly enter: () => void;
  readonly exit: () => void;
  readonly dispose: () => void;
}

const browserFullscreenHost = (): FullscreenHost | null => {
  if (typeof document === "undefined") return null;

  const root = document.documentElement;

  return {
    isEnabled: () => document.fullscreenEnabled,
    hasFullscreen: () => document.fullscreenElement !== null,
    isRootFullscreen: () => document.fullscreenElement === root,
    request: () => root.requestFullscreen(),
    exit: () => document.exitFullscreen(),
    subscribe: (listener) => {
      document.addEventListener("fullscreenchange", listener);

      return () => document.removeEventListener("fullscreenchange", listener);
    },
  };
};

const settleExit = (host: FullscreenHost): void => {
  if (!host.isRootFullscreen()) return;

  try {
    void Promise.resolve(host.exit()).catch(() => undefined);
  } catch {
    return;
  }
};

/**
 * Coordinates browser fullscreen on the root element while falling back cleanly to a full-viewport
 * overlay when browser fullscreen is unavailable, rejected, or already owned externally.
 */
export function createRadioFullscreen(
  host: FullscreenHost | null,
  onExternalExit: () => void,
): RadioFullscreenController {
  if (host === null) {
    return {
      enter: () => undefined,
      exit: () => undefined,
      dispose: () => undefined,
    };
  }

  let owned = false;
  let requestToken = 0;
  let disposed = false;

  const handleFullscreenChange = (): void => {
    if (!owned || host.isRootFullscreen()) return;

    owned = false;
    requestToken += 1;

    if (!disposed) onExternalExit();
  };

  const unsubscribe = host.subscribe(handleFullscreenChange);

  const enter = (): void => {
    if (disposed || owned || !host.isEnabled() || host.hasFullscreen()) return;

    const token = ++requestToken;

    const enterFullscreen = async (): Promise<void> => {
      try {
        await host.request();
      } catch {
        return;
      }

      if (disposed || token !== requestToken) {
        settleExit(host);

        return;
      }

      if (host.isRootFullscreen()) owned = true;
    };

    void enterFullscreen();
  };

  const exit = (): void => {
    requestToken += 1;

    if (!owned) return;

    owned = false;
    settleExit(host);
  };

  const dispose = (): void => {
    disposed = true;
    unsubscribe();
    exit();
  };

  return { enter, exit, dispose };
}

/** React hook binding {@link createRadioFullscreen} to the browser document lifecycle. */
export function useRadioFullscreen(
  onExternalExit: () => void,
): Pick<RadioFullscreenController, "enter" | "exit"> {
  const onExitRef = useRef(onExternalExit);

  useEffect(() => {
    onExitRef.current = onExternalExit;
  }, [onExternalExit]);

  const controllerRef = useRef<RadioFullscreenController | null>(null);

  useEffect(() => {
    const controller = createRadioFullscreen(browserFullscreenHost(), () => onExitRef.current());
    controllerRef.current = controller;

    return () => {
      controller.dispose();
      controllerRef.current = null;
    };
  }, []);

  const enter = useCallback(() => {
    controllerRef.current?.enter();
  }, []);

  const exit = useCallback(() => {
    controllerRef.current?.exit();
  }, []);

  return { enter, exit };
}
