import { describeFailure } from "@lar-media/mobile-core/failure";
import type { AppRecord } from "@lar-media/mobile-core/records";
import { Predicate } from "effect";

import { can } from "./me";
import type { Me } from "./me";

/** The phases the root stack switches between. */
export type SessionPhase =
  /** No server remembered: Welcome and Connect. */
  | { readonly kind: "disconnected" }
  /** A server is remembered and the app is still hearing from it; the splash stays up. */
  | { readonly kind: "connecting" }
  /**
   * The remembered server has not answered for a while. `unreadable` is set when it answered, but
   * with a signed-in person this app can't read.
   */
  | { readonly kind: "unreachable"; readonly unreadable?: Unreadable }
  /**
   * The server has an owner, and this app is signed out. `person` is who this app last signed in
   * as here: the app then asks for their password again rather than using the phone's grant (D59).
   */
  | { readonly kind: "signedOut"; readonly person: AppRecord["person"] }
  /** The server has no owner yet. */
  | { readonly kind: "needsOwner" }
  /** Signed in with a session that may see no photos. */
  | { readonly kind: "withoutPhotos"; readonly me: Me; readonly saved: boolean }
  /**
   * Signed in. `saved` while what the server said rests on the answers this phone saved at an
   * earlier launch, so the server has not answered yet.
   */
  | { readonly kind: "ready"; readonly me: Me; readonly saved: boolean };

/** A signed-in person this app can't read, as the out-of-reach screen shows it. */
export interface Unreadable {
  /** The line `describeFailure` gives, which asks to update the side that runs the older release. */
  readonly line: string;
  /** Asks the server for the signed-in person again, on the same connection. */
  readonly retry: () => void;
}

/** What the phase is derived from; `undefined` means the server has not answered yet. */
export interface PhaseInputs {
  /** Whether the server has been silent long enough to call it unreachable. */
  readonly silent: boolean;
  /** The platform client's session, and whether the launch's silent sign-in is decided (D48). */
  readonly auth: "loading" | "signedIn" | "signedOut";
  readonly launch: "pending" | "done" | "failed";
  /** A sign-in is between its session opening and its device enrolled. */
  readonly signingIn: boolean;
  readonly hasOwner: boolean | undefined;
  readonly me: Me | Error | undefined;
  /** Asks the server for `me` again after it failed. */
  readonly retryMe: () => void;
  /** Whether `hasOwner` or `me` is an answer this phone saved at an earlier launch. */
  readonly saved: boolean;
  /** Whether `me`'s failure is the core refusing the session, which the SDK settles itself. */
  readonly refused: boolean;
  /** Who this app last signed in as on this server. */
  readonly person: AppRecord["person"];
}

/**
 * The phase for what the connected server has said so far. A server without an owner always asks
 * for the owner, even when an old session is still stored for it.
 */
export const sessionPhase = (inputs: PhaseInputs): SessionPhase => {
  const waiting: SessionPhase = { kind: inputs.silent ? "unreachable" : "connecting" };

  // Saved answers stand in only while the server may still answer.
  if (inputs.saved && inputs.silent) return waiting;

  if (inputs.hasOwner === undefined || inputs.auth === "loading") return waiting;

  if (!inputs.hasOwner) return { kind: "needsOwner" };

  if (inputs.auth === "signedOut") {
    if (inputs.launch === "pending") return waiting;

    // The phone's grant could not be exchanged for a reason other than a refusal.
    if (inputs.launch === "failed") return { kind: "unreachable" };

    return { kind: "signedOut", person: inputs.person };
  }

  const { me } = inputs;

  if (inputs.signingIn || me === undefined) return waiting;

  if (me instanceof Error) {
    // The SDK refreshes once on a refusal, then signs out (D51).
    if (inputs.refused) return waiting;

    return Predicate.isTagged(me, "ProtocolError")
      ? { kind: "unreachable", unreadable: { line: describeFailure(me), retry: inputs.retryMe } }
      : { kind: "unreachable" };
  }

  return { kind: can(me, "photos") ? "ready" : "withoutPhotos", me, saved: inputs.saved };
};

/** A phase the root stack has screens for. */
export type SettledPhase = Exclude<SessionPhase, { readonly kind: "connecting" }>;

/** Whether `phase` shows what the server said, not what this phone saved. */
const heardFromServer = (phase: SettledPhase): boolean =>
  phase.kind !== "disconnected" &&
  phase.kind !== "unreachable" &&
  !("saved" in phase && phase.saved);

/**
 * `next` when it has screens, else the phase already on screen. A reconnect or a token refresh
 * then keeps the screens, and their navigation, in place, and losing the server after it answered
 * stays on screen too; only a server that never answered this launch shows as unreachable, even
 * over screens drawn from saved answers.
 */
export const settle = (next: SessionPhase, shown: SettledPhase | null): SettledPhase | null => {
  if (next.kind === "connecting") return shown;

  const answered = shown !== null && heardFromServer(shown);

  return next.kind === "unreachable" && answered ? shown : next;
};

/** Whether `next` shows the screens of `shown`, for the same person and on answers as fresh. */
export const sameScreens = (next: SettledPhase, shown: SettledPhase | null): boolean => {
  if (shown === null || next.kind !== shown.kind) return false;

  if (!("me" in next) || !("me" in shown)) return true;

  return next.me.userId === shown.me.userId && next.saved === shown.saved;
};
