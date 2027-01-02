/**
 * Shared QR scan routing and camera scan state machine for every Lar iOS app.
 */
import { useEffect, useRef, useState } from "react";

import { readScannedCode } from "./scanned-code";
import type { ScannedCode } from "./scanned-code";
import { displayHost, sameServer } from "./server";
import type { TvSetupLink } from "./tv-setup-link";

export type ScanSession = "signedOut" | "approves" | "cannotApprove";

export interface ScanPlace {
  readonly server: string | null;
  readonly session: ScanSession;
}

export type ScanAction<Invite> =
  | { readonly kind: "openInvite"; readonly invite: Invite }
  | { readonly kind: "setUpTv"; readonly tv: TvSetupLink }
  | { readonly kind: "approve"; readonly userCode: string }
  | { readonly kind: "connect"; readonly server: string }
  | { readonly kind: "say"; readonly message: string };

const say = <Invite>(message: string): ScanAction<Invite> => ({ kind: "say", message });

/** Decides what scanning `scanned` does at `place`. */
export const scanAction = <Invite>(
  scanned: ScannedCode<Invite>,
  place: ScanPlace,
): ScanAction<Invite> => {
  if (scanned.kind === "invite") return { kind: "openInvite", invite: scanned.invite };

  if (scanned.kind === "tv") {
    if (place.session === "signedOut") return say("Sign in first to set up your Apple TV.");

    return place.session === "approves"
      ? { kind: "setUpTv", tv: scanned.tv }
      : say("Sign in with your password to approve devices.");
  }

  if (scanned.kind === "server") {
    return place.server !== null && sameServer(scanned.server, place.server)
      ? say(`Already connected to ${displayHost(scanned.server)}.`)
      : { kind: "connect", server: scanned.server };
  }

  if (scanned.kind === "unknown") return say("This QR code isn’t for Lar.");

  if (place.session === "signedOut") return say("Sign in first to approve this device.");

  if (
    scanned.server !== null &&
    place.server !== null &&
    !sameServer(scanned.server, place.server)
  ) {
    return say(`This device is signing in to ${displayHost(scanned.server)}.`);
  }

  return place.session === "approves"
    ? { kind: "approve", userCode: scanned.userCode }
    : say("Sign in with your password to approve devices.");
};

export type QrScanOutcome =
  | { readonly kind: "ready"; readonly apply: () => void; readonly connects?: boolean }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "cancelled" };

export interface QrScannerOptions<Invite> {
  readonly parseInvite: (text: string) => Invite | null;
  readonly server: string | null;
  readonly session: ScanSession;
  readonly onAccepted?: () => void;
  readonly onSetUpTv: (tv: TvSetupLink) => void;
  readonly onApprove: (userCode: string) => void;
  readonly onOpenInvite: (invite: Invite) => Promise<QrScanOutcome>;
  readonly onConnect: (server: string) => Promise<QrScanOutcome>;
  /** Closes the scanner before applying a ready outcome, unless `outcome.connects` is true. */
  readonly onLeave: () => void;
}

/** Deduplicates camera frames, tracks in-flight opens, and drops results after unmount. */
export const useQrScanner = <Invite>(options: QrScannerOptions<Invite>) => {
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const last = useRef<string | null>(null);
  const opening = useRef(false);
  const open = useRef(true);

  useEffect(() => {
    open.current = true;

    return () => {
      open.current = false;
    };
  }, []);

  const onScan = async (data: string) => {
    if (opening.current || data === last.current) return;
    last.current = data;

    const action = scanAction(readScannedCode(data, options.parseInvite), {
      server: options.server,
      session: options.session,
    });

    if (action.kind === "say") {
      setMessage(action.message);

      return;
    }

    setMessage(null);
    options.onAccepted?.();

    if (action.kind === "setUpTv") {
      options.onSetUpTv(action.tv);

      return;
    }

    if (action.kind === "approve") {
      options.onApprove(action.userCode);

      return;
    }

    opening.current = true;
    setBusy(true);

    const result =
      action.kind === "openInvite"
        ? await options.onOpenInvite(action.invite)
        : await options.onConnect(action.server);

    opening.current = false;

    if (!open.current) return;
    setBusy(false);

    if (result.kind === "failed") {
      last.current = null;
      setMessage(result.message);
    }

    if (result.kind !== "ready") return;

    if (result.connects !== true) options.onLeave();
    result.apply();
  };

  return { busy, message, onScan };
};
