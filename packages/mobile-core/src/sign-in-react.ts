/**
 * The React side of `sign-in.ts` shared by every Lar iOS app: the gate that keeps screens waiting
 * between session open and device enrollment, the `useMobileSignIn` hook that wires every sign-in
 * path through it, and the shared device-code and sign-in QR invite hooks.
 */
import type { PlatformInvite, PlatformPassword, PlatformReset } from "@lar-media/sdk/promise";
import { usePlatform, usePlatformStatus } from "@lar-media/sdk/react";
import { Predicate } from "effect";
import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import type { ReactNode } from "react";

import type { UserId } from "./accounts";
import { approvalLink, useSecondClock } from "./device-code";
import { describeFailure, isFailure } from "./failure";
import * as SignIn from "./sign-in";
import type { MobilePendingDeviceSignIn, Phone, SignInPlatform } from "./sign-in";
import { useMakeSignInInvite } from "./use-accounts";
import type { MadeInvite } from "./use-accounts";

interface Gate {
  /** True while a sign-in is between its session opening and its device enrolled. */
  readonly busy: boolean;
  readonly hold: <A>(work: () => Promise<A>) => Promise<A>;
}

const GateContext = createContext<Gate | null>(null);

/**
 * Holds whether a sign-in is under way. The platform client reports signed in as soon as the
 * session opens, before the app issued its grant and enrolled, so the screens wait for `busy` to
 * clear before they move on.
 */
export function SignInGate({ children }: { readonly children: ReactNode }) {
  const [running, setRunning] = useState(0);

  const hold = useCallback(async <A>(work: () => Promise<A>): Promise<A> => {
    setRunning((count) => count + 1);

    try {
      return await work();
    } finally {
      setRunning((count) => count - 1);
    }
  }, []);

  const value = useMemo(() => ({ busy: running > 0, hold }), [running, hold]);

  return createElement(GateContext.Provider, { value }, children);
}

const useGate = (): Gate => {
  const gate = useContext(GateContext);

  if (gate === null) throw new Error("useSignIn must be used inside SignInGate");

  return gate;
};

/** Whether a sign-in is between its session opening and its device enrolled. */
export const useSigningIn = (): boolean => useGate().busy;

/** The ways a mobile app signs in to its server, each finished with the phone's grant and enrolling. */
export interface SignIns {
  /** Signs in with a password, which also issues the phone's grant (D64). */
  readonly password: (credentials: PlatformPassword) => Promise<void>;
  /** Creates the server's owner from the app and signs in. */
  readonly setUpOwner: (credentials: PlatformPassword) => Promise<void>;
  /** Creates an account from an invite and signs in. */
  readonly acceptInvite: (invite: PlatformInvite) => Promise<void>;
  /** Sets a new password from a reset link and signs in with it. */
  readonly resetPassword: (reset: PlatformReset) => Promise<void>;
  /** Starts a sign-in another signed-in device approves. */
  readonly startDeviceSignIn: () => Promise<MobilePendingDeviceSignIn>;
  /**
   * Signs in silently with the phone's grant when this app never had a session of its own (D48,
   * D59).
   */
  readonly onLaunch: () => Promise<SignIn.LaunchSignIn>;
}

/** Wires every mobile sign-in path through a gate's `hold` function. */
export const gatedSignIns = (
  platform: SignInPlatform,
  phone: Phone,
  hold: Gate["hold"],
): SignIns => ({
  password: (credentials) => hold(() => SignIn.signInWithPassword(platform, phone, credentials)),
  setUpOwner: (credentials) => hold(() => SignIn.setUpOwner(platform, phone, credentials)),
  acceptInvite: (invite) => hold(() => SignIn.acceptInvite(platform, phone, invite)),
  resetPassword: (reset) => hold(() => SignIn.resetPassword(platform, phone, reset)),
  startDeviceSignIn: async () => {
    const pending = await SignIn.startDeviceSignIn(platform, phone);

    return { ...pending, complete: (options) => hold(() => pending.complete(options)) };
  },
  onLaunch: () => hold(() => SignIn.signInOnLaunch(platform, phone)),
});

/** The sign-ins for `phone`, each held in the surrounding `SignInGate`. */
export const useMobileSignIn = (phone: Phone): SignIns => {
  const platform = usePlatform();
  const { hold } = useGate();
  const { own, shared, server, deviceName } = phone;

  return useMemo(
    () => gatedSignIns(platform, { own, shared, server, deviceName }, hold),
    [platform, own, shared, server, deviceName, hold],
  );
};

export type DeviceSignInAttempt =
  | { readonly kind: "starting" }
  | {
      readonly kind: "waiting";
      readonly userCode: string;
      readonly verificationUrl: string;
      readonly expiresAt: number;
    }
  /** Approved: the session is open and this device is enrolling, so a new code would come too late. */
  | { readonly kind: "finishing" }
  | { readonly kind: "expired" }
  | { readonly kind: "failed"; readonly message: string };

/** Starts a device sign-in and waits for approval, aborting cleanly if the screen closes. */
export const useDeviceSignIn = (
  startDeviceSignIn: SignIns["startDeviceSignIn"],
  mediaUrl: string,
): DeviceSignInAttempt => {
  const [attempt, setAttempt] = useState<DeviceSignInAttempt>({ kind: "starting" });
  const status = usePlatformStatus();

  useEffect(() => {
    const stop = new AbortController();

    void (async () => {
      try {
        const pending = await startDeviceSignIn();

        if (stop.signal.aborted) return;
        setAttempt({
          kind: "waiting",
          userCode: pending.userCode,
          verificationUrl: approvalLink(mediaUrl, pending.userCode),
          expiresAt: pending.expiresAt,
        });
        await pending.complete({ signal: stop.signal });
      } catch (cause) {
        if (stop.signal.aborted) return;
        setAttempt(
          Predicate.isTagged(cause, "DeviceSignInRefused")
            ? { kind: "expired" }
            : { kind: "failed", message: describeFailure(cause) },
        );
      }
    })();

    return () => stop.abort();
  }, [startDeviceSignIn, mediaUrl]);

  return attempt.kind === "waiting" && status === "signedIn" ? { kind: "finishing" } : attempt;
};

export type SignInQrInviteState =
  | { readonly status: "making" }
  | { readonly status: "made"; readonly invite: MadeInvite }
  | { readonly status: "failed"; readonly message: string; readonly refused: boolean };

/** Creates a one-time sign-in QR invite with a 1-second countdown and retry trigger. */
export const useSignInQrInvite = (options: {
  readonly accountUrl: string;
  readonly userId: UserId;
  readonly forbidden: string;
}) => {
  const { accountUrl, userId, forbidden } = options;
  const make = useMakeSignInInvite(accountUrl);
  const [round, setRound] = useState(0);
  const [state, setState] = useState<SignInQrInviteState>({ status: "making" });
  const now = useSecondClock(state.status === "made");

  useEffect(() => {
    const stop = new AbortController();

    setState({ status: "making" });
    void (async () => {
      try {
        const invite = await make(userId);

        if (!stop.signal.aborted) setState({ status: "made", invite });
      } catch (cause) {
        if (stop.signal.aborted) return;
        const refused = isFailure(cause, "Forbidden");

        setState({
          status: "failed",
          message: refused ? forbidden : describeFailure(cause),
          refused,
        });
      }
    })();

    return () => stop.abort();
  }, [make, userId, forbidden, round]);

  const again = useCallback(() => {
    setRound((current) => current + 1);
  }, []);

  return { state, now, again };
};
