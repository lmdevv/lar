import { isFailure } from "@lar-media/mobile-core/failure";
import { lastPerson } from "@lar-media/mobile-core/sign-in";
import { useSigningIn } from "@lar-media/mobile-core/sign-in-react";
import { usePlatform, usePlatformQuery, usePlatformStatus } from "@lar-media/sdk/react";
import type { QueryState } from "@lar-media/sdk/react";
import { createContext, use, useEffect, useState } from "react";

import { appKeychains } from "@/lib/keychains";
import type { Me } from "@/lib/me";
import { sameScreens, sessionPhase, settle } from "@/lib/session-phase";
import type { SessionPhase, SettledPhase } from "@/lib/session-phase";

import { useConnection, useConnectionControls } from "./connection";
import { useSignIn } from "./sign-in";

/** How long a remembered server may stay silent at launch before the app offers a way out. */
const SILENT_AFTER_MS = 8000;

type Launch = "pending" | "done" | "failed";

/**
 * Signs the app in silently once, when it opens signed out and never had a session of its own,
 * from the grant the phone's shared keychain holds (D48). Pending until that is decided.
 */
const useLaunchSignIn = (status: "loading" | "signedIn" | "signedOut"): Launch => {
  const { onLaunch } = useSignIn();
  const [launch, setLaunch] = useState<Launch>("pending");

  if (status === "signedIn" && launch === "pending") setLaunch("done");

  useEffect(() => {
    if (status !== "signedOut" || launch !== "pending") return undefined;

    const stop = new AbortController();

    const run = async () => {
      try {
        await onLaunch();

        if (!stop.signal.aborted) setLaunch("done");
      } catch {
        if (!stop.signal.aborted) setLaunch("failed");
      }
    };

    void run();

    return () => stop.abort();
  }, [status, launch, onLaunch]);

  return launch;
};

/** Whether `waiting` has lasted `SILENT_AFTER_MS`. */
const useSilent = (waiting: boolean): boolean => {
  const [silent, setSilent] = useState(false);

  if (!waiting && silent) setSilent(false);

  useEffect(() => {
    if (!waiting) return undefined;

    const timer = setTimeout(() => setSilent(true), SILENT_AFTER_MS);

    return () => clearTimeout(timer);
  }, [waiting]);

  return waiting && silent;
};

/** What the core said: the data, else the failure, else undefined while it has said nothing. */
const answerOf = <A,>(state: QueryState<A>) => {
  if (state.status === "success") return state.data;

  return state.status === "error" ? state.error : undefined;
};

const isSaved = <A,>(state: QueryState<A>): boolean =>
  state.status === "success" && state.saved === true;

const useLivePhase = (): SessionPhase => {
  const platform = usePlatform();
  const { mediaUrl } = useConnection();
  const status = usePlatformStatus();
  const signingIn = useSigningIn();
  const launch = useLaunchSignIn(status);
  const info = usePlatformQuery(platform.core.server.info);

  const me = usePlatformQuery(
    platform.core.auth.sessions.current,
    ...(status === "signedIn" ? [] : (["skip"] as const)),
  );

  // Only the server's own answer counts: a saved one stands in until it comes or the wait runs out.
  const silent = useSilent(info.status !== "success" || isSaved(info));

  return sessionPhase({
    silent,
    auth: status,
    launch,
    signingIn,
    hasOwner: info.status === "success" ? info.data.hasOwner : undefined,
    me: answerOf(me),
    retryMe: () => {
      if (me.status === "error") me.retry();
    },
    saved: isSaved(info) || isSaved(me),
    refused: me.status === "error" && isFailure(me.error, "Unauthenticated"),
    person: lastPerson({ own: appKeychains().own, server: mediaUrl }),
  });
};

/**
 * The phase whose screens are on show: the live phase once it has screens, else the last one
 * that did, or null before the server first answers (the splash stays up).
 */
export const useSettledPhase = (): SettledPhase | null => {
  const live = useLivePhase();
  const { attempt } = useConnectionControls();

  // Try again keeps the out-of-reach screen on show while the server is asked again.
  const [shown, setShown] = useState<SettledPhase | null>(
    attempt > 0 ? { kind: "unreachable" } : null,
  );

  const next = settle(live, shown);

  if (next !== null && !sameScreens(next, shown)) setShown(next);

  return next;
};

/** The settled phase, shared so screens read it without subscribing again; null when disconnected. */
export const SessionPhaseContext = createContext<SettledPhase | null>(null);

/**
 * The phase the screens on show belong to.
 *
 * @throws When used outside the connected app, a programming error.
 */
export const useSessionPhase = (): SettledPhase => {
  const phase = use(SessionPhaseContext);

  if (phase === null) throw new Error("useSessionPhase must be used inside the connected app");

  return phase;
};

/**
 * The signed-in person. Use only on screens that show once signed in.
 *
 * @throws When used before anyone is signed in, a programming error.
 */
export const useMe = (): Me => {
  const phase = useSessionPhase();

  if (!("me" in phase)) throw new Error("useMe must be used once signed in");

  return phase.me;
};
