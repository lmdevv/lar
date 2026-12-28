/**
 * Protocol codecs and state machines for one-scan Apple TV setup over an encrypted local link.
 *
 * Plain TypeScript with Effect `Schema` message decoding at the link boundary; no React and no
 * native module imports. Secrets (keys, links, and protocol payloads) are never logged or placed
 * in user-facing error text.
 */
import { Option, Schema } from "effect";

import { describeFailure, isFailure } from "./failure";
import type { LocalLinkHandle, LocalLinks } from "./local-links";
import { formatUserCode } from "./scanned-code";
import { connectManually, displayHost, normalizeServerUrl } from "./server";
import type { ConnectResult, ServerConnection } from "./server";
import { filterLocalSetupHosts, formatTvSetupLink } from "./tv-setup-link";
import type { TvSetupLink, TvSetupScheme } from "./tv-setup-link";

/** How long the TV waits before retrying when listening fails or no local network is available. */
export const TV_SETUP_RETRY_MS = 5_000;

/** How often an unused TV setup QR code rotates to a fresh key and port. */
export const TV_SETUP_RENEW_MS = 5 * 60 * 1000;

/** How long the iPhone waits, after sending the server address, for the TV's sign-in to be approved. */
export const PHONE_SETUP_CODE_TIMEOUT_MS = 30_000;

/** How long the iPhone waits, once the link opens, for the TV to say its name. */
export const PHONE_SETUP_HELLO_TIMEOUT_MS = 10_000;

/** How long the TV holds its sign-in loader for the iPhone before it shows the ordinary code. */
export const TV_SETUP_SIGN_IN_TIMEOUT_MS = 60_000;

/** Message shown on the iPhone when dialing the TV fails before the TLS handshake completes. */
export const PHONE_SETUP_CONNECT_FAILED =
  "Can't reach your Apple TV. Scan its code again, and check that both are on the same Wi-Fi and that Lar may use the local network in Settings.";

const SCAN_NEW_CODE_MESSAGE =
  "The connection to your Apple TV ended. Scan the new code on your TV.";

const CODE_TIMEOUT_MESSAGE = "Check your Apple TV. If it shows a code, scan it.";

const NonEmpty = Schema.String.check(Schema.isNonEmpty());

const TvToPhoneMessage = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("tv"),
    name: NonEmpty,
  }),
  Schema.Struct({
    kind: Schema.Literal("unreachable"),
  }),
  Schema.Struct({
    kind: Schema.Literal("code"),
    userCode: NonEmpty,
  }),
  /** The TV already belongs to this server, so it opened its picker and needs no sign-in code. */
  Schema.Struct({
    kind: Schema.Literal("connected"),
  }),
]);

const PhoneToTvMessage = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("server"),
    mediaUrl: NonEmpty,
    convexUrl: NonEmpty,
    moviesUrl: NonEmpty,
  }),
  Schema.Struct({
    kind: Schema.Literal("approved"),
  }),
]);

const TvToPhoneJson = Schema.fromJsonString(TvToPhoneMessage);

const PhoneToTvJson = Schema.fromJsonString(PhoneToTvMessage);

const decodeTvToPhone = Schema.decodeUnknownOption(TvToPhoneJson);

const encodeTvToPhone = Schema.encodeSync(TvToPhoneJson);

const decodePhoneToTv = Schema.decodeUnknownOption(PhoneToTvJson);

const encodePhoneToTv = Schema.encodeSync(PhoneToTvJson);

/** Timer scheduling function returning a cancel callback. */
export type ScheduleFn = (ms: number, run: () => void) => () => void;

const defaultSchedule: ScheduleFn = (ms, run) => {
  const timer = setTimeout(run, ms);

  return () => clearTimeout(timer);
};

/** Discriminated lifecycle state of the Apple TV side of QR setup. */
export type TvSetupState =
  | { readonly kind: "off" }
  | { readonly kind: "waiting"; readonly code: string }
  | { readonly kind: "joined" }
  | { readonly kind: "checking" }
  | { readonly kind: "signingIn" }
  | { readonly kind: "approved" };

/** Conditions controlling whether the Apple TV should listen for a setup phone. */
export interface TvSetupConditions {
  readonly hasServer: boolean;
  readonly active: boolean;
}

/** Options for creating a TV setup state machine. */
export interface TvSetupControllerOptions {
  readonly links: LocalLinks;
  readonly scheme: TvSetupScheme;
  readonly tvName: string;
  readonly hasServer: boolean;
  readonly active: boolean;
  /** Called once the TV verified both server endpoints from the phone. */
  readonly onConnect: (connection: ServerConnection) => void;
  /** Probes `(mediaUrl, convexUrl)` before saving the server; defaults to `connectManually`. */
  readonly probe?: (mediaUrl: string, convexUrl: string) => Promise<ConnectResult>;
  readonly schedule?: ScheduleFn;
}

/** Imperative controller for the Apple TV side of QR setup. */
export interface TvSetupController {
  readonly getState: () => TvSetupState;
  readonly subscribe: (listener: (state: TvSetupState) => void) => () => void;
  /** Updates whether the TV already has a server and whether the app is in the foreground. */
  readonly setConditions: (conditions: TvSetupConditions) => void;
  /** Sends the TV's device sign-in code to the connected iPhone while in `signingIn`. */
  readonly sendUserCode: (userCode: string) => void;
  /** Tells the iPhone the TV is connected and needs no sign-in code, and ends setup. */
  readonly connected: () => void;
  /** Ends an active `signingIn` or `approved` setup handoff and closes any remaining link. */
  readonly end: () => void;
  /** Releases all listeners, timers, and links. */
  readonly dispose: () => void;
}

/** Creates the Apple TV setup state machine over `options.links`. */
export const createTvSetupController = (options: TvSetupControllerOptions): TvSetupController => {
  const probe = options.probe ?? connectManually;
  const schedule = options.schedule ?? defaultSchedule;

  let state: TvSetupState = { kind: "off" };
  let hasServer = options.hasServer;
  let active = options.active;
  let disposed = false;
  let generation = 0;
  let listening = false;
  let sentCode = false;
  let activeLink: LocalLinkHandle | null = null;
  let cancelTimer: (() => void) | null = null;
  const subscribers = new Set<(next: TvSetupState) => void>();

  const clearTimer = (): void => {
    cancelTimer?.();
    cancelTimer = null;
  };

  const emit = (next: TvSetupState): void => {
    if (
      state.kind === next.kind &&
      (state.kind !== "waiting" || (next.kind === "waiting" && state.code === next.code))
    ) {
      return;
    }

    state = next;

    for (const listener of subscribers) {
      listener(state);
    }
  };

  const detachAndCloseLink = (): void => {
    const link = activeLink;

    activeLink = null;
    link?.close();
  };

  const shouldListen = (): boolean => !disposed && !hasServer && active;

  const scheduleRetry = (): void => {
    clearTimer();

    if (!shouldListen()) return;

    const retryGen = generation;

    cancelTimer = schedule(TV_SETUP_RETRY_MS, () => {
      cancelTimer = null;

      if (retryGen !== generation || !shouldListen()) return;

      startListening();
    });
  };

  const handleLinkClosed = (linkGen: number): void => {
    if (linkGen !== generation || disposed) return;

    activeLink = null;

    if (state.kind === "approved") return;

    clearTimer();

    if (state.kind === "signingIn") {
      generation += 1;
      emit({ kind: "off" });

      return;
    }

    if (state.kind === "waiting") {
      generation += 1;
      emit({ kind: "off" });
      scheduleRetry();

      return;
    }

    // Closed in `joined` or `checking` (or before server accepted): rotate to a fresh code.
    if (shouldListen()) {
      startListening();
    } else {
      generation += 1;
      emit({ kind: "off" });
    }
  };

  const rejectMessageAndClose = (linkGen: number): void => {
    if (linkGen !== generation || disposed) return;

    detachAndCloseLink();
    handleLinkClosed(linkGen);
  };

  const handleServerOffer = (
    linkGen: number,
    offer: {
      readonly mediaUrl: string;
      readonly convexUrl: string;
      readonly moviesUrl: string;
    },
  ): void => {
    const mediaUrl = normalizeServerUrl(offer.mediaUrl);
    const convexUrl = normalizeServerUrl(offer.convexUrl);
    const moviesUrl = normalizeServerUrl(offer.moviesUrl);

    if (mediaUrl === null || convexUrl === null || moviesUrl === null) {
      rejectMessageAndClose(linkGen);

      return;
    }

    emit({ kind: "checking" });

    const notifyUnreachable = (): void => {
      const link = activeLink;

      activeLink = null;
      clearTimer();
      link?.send(encodeTvToPhone({ kind: "unreachable" }));
      link?.close();

      if (shouldListen()) {
        startListening();
      } else {
        generation += 1;
        emit({ kind: "off" });
      }
    };

    void (async () => {
      try {
        const result = await probe(mediaUrl, convexUrl);

        if (linkGen !== generation || disposed || state.kind !== "checking") return;

        if (!result.ok) {
          notifyUnreachable();

          return;
        }

        sentCode = false;
        hasServer = true;
        emit({ kind: "signingIn" });
        clearTimer();
        cancelTimer = schedule(TV_SETUP_SIGN_IN_TIMEOUT_MS, () => {
          cancelTimer = null;

          if (linkGen === generation) endSetup();
        });
        options.onConnect({
          mediaUrl: result.connection.mediaUrl,
          convexUrl: result.connection.convexUrl,
          moviesUrl,
        });
      } catch {
        if (linkGen !== generation || disposed || state.kind !== "checking") return;

        notifyUnreachable();
      }
    })();
  };

  const endSetup = (): void => {
    if (disposed) return;

    if (state.kind !== "signingIn" && state.kind !== "approved") return;

    generation += 1;
    listening = false;
    sentCode = false;
    clearTimer();
    detachAndCloseLink();
    emit({ kind: "off" });

    if (shouldListen()) startListening();
  };

  const startListening = (): void => {
    generation += 1;
    const linkGen = generation;

    listening = false;
    sentCode = false;
    clearTimer();
    detachAndCloseLink();

    if (!shouldListen()) {
      emit({ kind: "off" });

      return;
    }

    let key: string;

    try {
      key = options.links.randomKey();
    } catch {
      emit({ kind: "off" });
      scheduleRetry();

      return;
    }

    listening = true;

    void (async () => {
      try {
        const handle = await options.links.listen(key, {
          onOpen: () => {
            if (linkGen !== generation || disposed) return;

            if (state.kind !== "waiting") {
              rejectMessageAndClose(linkGen);

              return;
            }

            clearTimer();
            emit({ kind: "joined" });
            activeLink?.send(encodeTvToPhone({ kind: "tv", name: options.tvName }));
          },
          onMessage: (text) => {
            if (linkGen !== generation || disposed) return;

            const decoded = decodePhoneToTv(text);

            if (Option.isNone(decoded)) {
              rejectMessageAndClose(linkGen);

              return;
            }

            const message = decoded.value;

            if (state.kind === "joined" && message.kind === "server") {
              handleServerOffer(linkGen, message);

              return;
            }

            if (state.kind === "signingIn" && sentCode && message.kind === "approved") {
              emit({ kind: "approved" });
              detachAndCloseLink();

              return;
            }

            rejectMessageAndClose(linkGen);
          },
          onClose: () => {
            handleLinkClosed(linkGen);
          },
        });

        if (linkGen !== generation || !shouldListen()) {
          handle.close();

          return;
        }

        listening = false;

        const hosts = filterLocalSetupHosts(handle.hosts);

        if (hosts.length === 0 || handle.port < 1 || handle.port > 65535) {
          handle.close();
          emit({ kind: "off" });
          scheduleRetry();

          return;
        }

        activeLink = handle;
        emit({
          kind: "waiting",
          code: formatTvSetupLink(options.scheme, { hosts, port: handle.port, key }),
        });

        clearTimer();
        cancelTimer = schedule(TV_SETUP_RENEW_MS, () => {
          cancelTimer = null;

          if (linkGen !== generation || disposed || state.kind !== "waiting") return;

          startListening();
        });
      } catch {
        if (linkGen !== generation || disposed) return;

        listening = false;
        emit({ kind: "off" });
        scheduleRetry();
      }
    })();
  };

  if (shouldListen()) {
    startListening();
  }

  return {
    getState: () => state,

    subscribe: (listener) => {
      subscribers.add(listener);

      return () => {
        subscribers.delete(listener);
      };
    },

    setConditions: (conditions) => {
      hasServer = conditions.hasServer;
      active = conditions.active;

      if (disposed) return;

      if (!active) {
        if (state.kind === "approved") {
          detachAndCloseLink();

          return;
        }

        generation += 1;
        listening = false;
        sentCode = false;
        clearTimer();
        detachAndCloseLink();
        emit({ kind: "off" });

        return;
      }

      if (hasServer) {
        if (state.kind === "signingIn" || state.kind === "approved") return;

        generation += 1;
        listening = false;
        sentCode = false;
        clearTimer();
        detachAndCloseLink();
        emit({ kind: "off" });

        return;
      }

      // `!hasServer && active`
      if (state.kind === "signingIn" || state.kind === "approved") {
        startListening();

        return;
      }

      if (state.kind === "off" && !listening && cancelTimer === null) {
        startListening();
      }
    },

    sendUserCode: (userCode) => {
      if (disposed || state.kind !== "signingIn" || activeLink === null || sentCode) return;

      const formatted = formatUserCode(userCode);

      if (formatted === null) return;

      sentCode = true;
      activeLink.send(encodeTvToPhone({ kind: "code", userCode: formatted }));
    },

    connected: () => {
      if (disposed || state.kind !== "signingIn" || sentCode) return;

      generation += 1;
      clearTimer();
      activeLink?.send(encodeTvToPhone({ kind: "connected" }));
      detachAndCloseLink();
      emit({ kind: "off" });
    },

    end: endSetup,

    dispose: () => {
      if (disposed) return;

      disposed = true;
      generation += 1;
      listening = false;
      clearTimer();
      detachAndCloseLink();
      subscribers.clear();
    },
  };
};

/** Discriminated lifecycle state of the iPhone side of Apple TV QR setup. */
export type PhoneTvSetupState =
  | { readonly kind: "connecting" }
  | { readonly kind: "asking"; readonly tvName: string }
  | { readonly kind: "sending"; readonly tvName: string }
  /** `signedIn` is false when the TV opened its picker, where a person still picks who is watching. */
  | { readonly kind: "done"; readonly tvName: string; readonly signedIn: boolean }
  | { readonly kind: "failed"; readonly message: string; readonly canRetry: boolean };

/** Options for creating the iPhone TV setup state machine. */
export interface PhoneTvSetupControllerOptions {
  readonly links: LocalLinks;
  readonly link: TvSetupLink;
  readonly server: ServerConnection;
  /** Approves the TV's device sign-in code with the signed-in person's scopes. */
  readonly approve: (userCode: string) => Promise<void>;
  readonly schedule?: ScheduleFn;
}

/** Imperative controller for the iPhone side of Apple TV QR setup. */
export interface PhoneTvSetupController {
  readonly getState: () => PhoneTvSetupState;
  readonly subscribe: (listener: (state: PhoneTvSetupState) => void) => () => void;
  /** Sends this iPhone's server connection and approves the TV's sign-in code. */
  readonly confirm: () => void;
  /** Retries dialing the TV when the failure happened before the link opened. */
  readonly retry: () => void;
  /** Cancels setup and closes the link immediately. */
  readonly cancel: () => void;
  /** Releases timers and closes the link when leaving the screen. */
  readonly dispose: () => void;
}

/** Creates the iPhone TV setup state machine over `options.links`. */
export const createPhoneTvSetupController = (
  options: PhoneTvSetupControllerOptions,
): PhoneTvSetupController => {
  const schedule = options.schedule ?? defaultSchedule;

  let state: PhoneTvSetupState = { kind: "connecting" };
  let disposed = false;
  let attemptId = 0;
  let opened = false;
  let approving = false;
  let activeLink: LocalLinkHandle | null = null;
  let cancelTimer: (() => void) | null = null;
  const subscribers = new Set<(next: PhoneTvSetupState) => void>();

  const clearTimer = (): void => {
    cancelTimer?.();
    cancelTimer = null;
  };

  const emit = (next: PhoneTvSetupState): void => {
    state = next;

    for (const listener of subscribers) {
      listener(state);
    }
  };

  const detachAndCloseLink = (): void => {
    const link = activeLink;

    activeLink = null;
    link?.close();
  };

  const fail = (message: string, canRetry: boolean): void => {
    clearTimer();
    detachAndCloseLink();
    emit({ kind: "failed", message, canRetry });
  };

  const isActiveSending = (id: number): boolean =>
    id === attemptId && !disposed && state.kind === "sending";

  const start = (): void => {
    attemptId += 1;
    const id = attemptId;

    opened = false;
    approving = false;
    clearTimer();
    detachAndCloseLink();
    emit({ kind: "connecting" });

    const connectState = { closed: false };

    const handle = options.links.connect(options.link.key, options.link.hosts, options.link.port, {
      onOpen: () => {
        if (id !== attemptId || disposed) return;

        opened = true;
        cancelTimer = schedule(PHONE_SETUP_HELLO_TIMEOUT_MS, () => {
          cancelTimer = null;

          if (id === attemptId && !disposed) fail(SCAN_NEW_CODE_MESSAGE, false);
        });
      },
      onMessage: (text) => {
        if (id !== attemptId || disposed) return;

        const decoded = decodeTvToPhone(text);

        if (Option.isNone(decoded)) {
          connectState.closed = true;
          fail(SCAN_NEW_CODE_MESSAGE, false);

          return;
        }

        const message = decoded.value;

        if (state.kind === "connecting" && opened && message.kind === "tv") {
          clearTimer();
          emit({ kind: "asking", tvName: message.name });

          return;
        }

        if (state.kind === "sending" && !approving && message.kind === "unreachable") {
          connectState.closed = true;
          fail(`Your Apple TV can't reach ${displayHost(options.server.mediaUrl)}.`, false);

          return;
        }

        if (state.kind === "sending" && !approving && message.kind === "connected") {
          const { tvName } = state;

          connectState.closed = true;
          clearTimer();
          detachAndCloseLink();
          emit({ kind: "done", tvName, signedIn: false });

          return;
        }

        if (state.kind === "sending" && !approving && message.kind === "code") {
          const userCode = formatUserCode(message.userCode);

          if (userCode === null) {
            connectState.closed = true;
            fail(SCAN_NEW_CODE_MESSAGE, false);

            return;
          }

          const tvName = state.tvName;

          approving = true;

          void (async () => {
            try {
              await options.approve(userCode);

              if (!isActiveSending(id)) return;

              const link = activeLink;

              activeLink = null;
              attemptId += 1;
              clearTimer();
              link?.send(encodePhoneToTv({ kind: "approved" }));
              link?.close();
              emit({ kind: "done", tvName, signedIn: true });
            } catch (cause) {
              if (!isActiveSending(id)) return;

              const messageText = isFailure(cause, "Expired")
                ? "That code has expired. Scan the new code on your TV."
                : describeFailure(cause);

              fail(messageText, false);
            }
          })();

          return;
        }

        connectState.closed = true;
        fail(SCAN_NEW_CODE_MESSAGE, false);
      },
      onClose: () => {
        if (id !== attemptId || disposed) return;

        connectState.closed = true;
        activeLink = null;

        // The TV may sign in and close before the approval answers here, so that answer decides.
        if (approving && state.kind === "sending") return;

        clearTimer();

        if (state.kind === "done" || state.kind === "failed") return;

        if (!opened) {
          emit({ kind: "failed", message: PHONE_SETUP_CONNECT_FAILED, canRetry: true });

          return;
        }

        emit({ kind: "failed", message: SCAN_NEW_CODE_MESSAGE, canRetry: false });
      },
    });

    if (id === attemptId && !disposed && !connectState.closed) {
      activeLink = handle;
    }
  };

  start();

  return {
    getState: () => state,

    subscribe: (listener) => {
      subscribers.add(listener);

      return () => {
        subscribers.delete(listener);
      };
    },

    confirm: () => {
      if (disposed || state.kind !== "asking" || activeLink === null) return;

      const id = attemptId;
      const tvName = state.tvName;

      emit({ kind: "sending", tvName });
      activeLink.send(
        encodePhoneToTv({
          kind: "server",
          mediaUrl: options.server.mediaUrl,
          convexUrl: options.server.convexUrl,
          moviesUrl: options.server.moviesUrl,
        }),
      );

      clearTimer();
      cancelTimer = schedule(PHONE_SETUP_CODE_TIMEOUT_MS, () => {
        cancelTimer = null;

        if (id !== attemptId || disposed || state.kind !== "sending") return;

        fail(CODE_TIMEOUT_MESSAGE, false);
      });
    },

    retry: () => {
      if (disposed || state.kind !== "failed" || !state.canRetry) return;

      start();
    },

    cancel: () => {
      if (disposed) return;

      attemptId += 1;
      clearTimer();
      detachAndCloseLink();
    },

    dispose: () => {
      if (disposed) return;

      disposed = true;
      attemptId += 1;
      clearTimer();
      detachAndCloseLink();
      subscribers.clear();
    },
  };
};
