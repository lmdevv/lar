/**
 * Thin React hooks over the Apple TV and iPhone QR setup state machines in `tv-setup.ts`.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";

import type { LocalLinks } from "./local-links";
import { connectManually } from "./server";
import type { ConnectResult, ServerConnection } from "./server";
import { createPhoneTvSetupController, createTvSetupController } from "./tv-setup";
import type {
  PhoneTvSetupController,
  PhoneTvSetupState,
  TvSetupController,
  TvSetupState,
} from "./tv-setup";
import type { TvSetupLink, TvSetupScheme } from "./tv-setup-link";

/** Options for `useTvSetup`. */
export interface UseTvSetupOptions {
  readonly links: LocalLinks;
  readonly scheme: TvSetupScheme;
  readonly tvName: string;
  readonly hasServer: boolean;
  readonly onConnect: (connection: ServerConnection) => void;
  readonly probe?: (mediaUrl: string, convexUrl: string) => Promise<ConnectResult>;
}

/** Live Apple TV setup state and actions exposed to the Connect and Sign-In screens. */
export interface TvSetupHandle {
  readonly state: TvSetupState;
  readonly sendUserCode: (userCode: string) => void;
  readonly connected: () => void;
  readonly end: () => void;
}

/** Whether the app is on screen. A system overlay makes it `inactive`, which keeps the link. */
const isOnScreen = (state: typeof AppState.currentState): boolean => state !== "background";

/**
 * Runs the Apple TV QR setup listener while disconnected and active, keeping the encrypted link
 * open through server connection into device sign-in.
 */
export const useTvSetup = (options: UseTvSetupOptions): TvSetupHandle => {
  const [state, setState] = useState<TvSetupState>({ kind: "off" });
  const [active, setActive] = useState<boolean>(() => isOnScreen(AppState.currentState));
  const controllerRef = useRef<TvSetupController | null>(null);
  const onConnectRef = useRef(options.onConnect);
  const probeRef = useRef(options.probe);
  const conditionsRef = useRef({ hasServer: options.hasServer, active });

  onConnectRef.current = options.onConnect;
  probeRef.current = options.probe;
  conditionsRef.current = { hasServer: options.hasServer, active };

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (next) => {
      setActive(isOnScreen(next));
    });

    return () => {
      subscription.remove();
    };
  }, []);

  useEffect(() => {
    const controller = createTvSetupController({
      links: options.links,
      scheme: options.scheme,
      tvName: options.tvName,
      hasServer: conditionsRef.current.hasServer,
      active: conditionsRef.current.active,
      onConnect: (connection) => onConnectRef.current(connection),
      probe: (mediaUrl, convexUrl) => (probeRef.current ?? connectManually)(mediaUrl, convexUrl),
    });

    controllerRef.current = controller;
    setState(controller.getState());
    const unsubscribe = controller.subscribe(setState);

    return () => {
      unsubscribe();
      controller.dispose();

      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    };
  }, [options.links, options.scheme, options.tvName]);

  useEffect(() => {
    controllerRef.current?.setConditions({ hasServer: options.hasServer, active });
  }, [options.hasServer, active]);

  const sendUserCode = useCallback((userCode: string) => {
    controllerRef.current?.sendUserCode(userCode);
  }, []);

  const connected = useCallback(() => {
    controllerRef.current?.connected();
  }, []);

  const end = useCallback(() => {
    controllerRef.current?.end();
  }, []);

  return { state, sendUserCode, connected, end };
};

/** Options for `usePhoneTvSetup`. */
export interface UsePhoneTvSetupOptions {
  readonly links: LocalLinks;
  readonly link: TvSetupLink;
  readonly server: ServerConnection;
  readonly approve: (userCode: string) => Promise<void>;
}

/** Live iPhone TV setup state and user actions for `/set-up-tv`. */
export interface PhoneTvSetupHandle {
  readonly state: PhoneTvSetupState;
  readonly confirm: () => void;
  readonly retry: () => void;
  readonly cancel: () => void;
}

/**
 * Connects to an Apple TV from `options.link`, awaits user confirmation, sends `options.server`,
 * and approves the TV's device sign-in code. Closes the link on unmount.
 */
export const usePhoneTvSetup = (options: UsePhoneTvSetupOptions): PhoneTvSetupHandle => {
  const [state, setState] = useState<PhoneTvSetupState>({ kind: "connecting" });
  const controllerRef = useRef<PhoneTvSetupController | null>(null);
  const approveRef = useRef(options.approve);
  const serverRef = useRef(options.server);

  approveRef.current = options.approve;
  serverRef.current = options.server;

  const hostsText = options.link.hosts.join(",");
  const port = options.link.port;
  const key = options.link.key;

  useEffect(() => {
    const controller = createPhoneTvSetupController({
      links: options.links,
      link: { hosts: hostsText.split(","), port, key },
      server: serverRef.current,
      approve: (userCode) => approveRef.current(userCode),
    });

    controllerRef.current = controller;
    setState(controller.getState());
    const unsubscribe = controller.subscribe(setState);

    return () => {
      unsubscribe();
      controller.dispose();

      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    };
  }, [options.links, hostsText, port, key]);

  const confirm = useCallback(() => {
    controllerRef.current?.confirm();
  }, []);

  const retry = useCallback(() => {
    controllerRef.current?.retry();
  }, []);

  const cancel = useCallback(() => {
    controllerRef.current?.cancel();
  }, []);

  return { state, confirm, retry, cancel };
};
