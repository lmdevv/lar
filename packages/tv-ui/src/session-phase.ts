/**
 * Pure session-phase helpers and launch timeout hook shared by Lar TV apps so transient loading
 * transitions never unmount active onboarding screens and unreachable servers never strand launch.
 */
import type { TvSessionPhase } from "@lar-media/mobile-core/shared-device";
import { useEffect, useState } from "react";

/** How long launch waits for an initial settled phase before offering recovery actions. */
export const TV_SLOW_LOAD_MS = 8000;

/** A TV lifecycle phase that corresponds to a mounted route group in the root navigator. */
export type SettledTvPhase = Extract<
  TvSessionPhase,
  { readonly kind: "disconnected" | "signedOut" | "picker" | "ready" }
>;

/** Whether `phase` owns a mounted route stack. */
export const isSettledTvPhase = <Phase extends { readonly kind: TvSessionPhase["kind"] }>(
  phase: Phase,
): phase is Extract<Phase, { readonly kind: SettledTvPhase["kind"] }> =>
  phase.kind === "disconnected" ||
  phase.kind === "signedOut" ||
  phase.kind === "picker" ||
  phase.kind === "ready";

/**
 * Holds the last settled TV phase across transient `joining`, `loading`, and `unreachable` states
 * so active onboarding screens (like QR code polling and enrollment) stay mounted instead of
 * aborting their in-flight requests. Drops a previous `ready` phase immediately when `signedIn`
 * becomes false so signed-in screens and audio never linger after sign-out.
 */
export const settledTvPhase = <Phase extends { readonly kind: TvSessionPhase["kind"] }>(
  phase: Phase,
  previous: Extract<Phase, { readonly kind: SettledTvPhase["kind"] }> | null,
  signedIn: boolean = true,
): Extract<Phase, { readonly kind: SettledTvPhase["kind"] }> | null => {
  if (isSettledTvPhase(phase)) return phase;

  if (!signedIn && previous?.kind === "ready") return null;

  return previous;
};

/**
 * Returns true once `waiting` has remained true for `timeoutMs`, resetting immediately whenever
 * `waiting` clears. Prevents an unreachable saved server from stranding launch on splash.
 */
export const useSlowLoad = (waiting: boolean, timeoutMs: number = TV_SLOW_LOAD_MS): boolean => {
  const [slow, setSlow] = useState(false);

  useEffect(() => {
    if (!waiting) {
      setSlow(false);

      return undefined;
    }

    const timer = setTimeout(() => {
      setSlow(true);
    }, timeoutMs);

    return () => {
      clearTimeout(timer);
      setSlow(false);
    };
  }, [waiting, timeoutMs]);

  return waiting && slow;
};
