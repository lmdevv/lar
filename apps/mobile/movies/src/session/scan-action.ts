import type { ScannedCode } from "@lar-media/mobile-core/scanned-code";

import { sameServer } from "@/lib/invite-link";
import type { InviteLink } from "@/lib/invite-link";
import { displayHost } from "@/lib/local-network";

/**
 * Who is signed in where the phone scans: no one, someone whose session approves devices (the
 * `account` scope), or someone whose session can't, such as one a device sign-in opened with fewer
 * scopes.
 */
export type ScanSession = "signedOut" | "approves" | "cannotApprove";

/** Where the phone stands when it scans. */
export interface ScanPlace {
  /** The connected server, or null on the welcome screens. */
  readonly server: string | null;
  readonly session: ScanSession;
}

/** What a scan does. */
export type ScanAction =
  /** Opens the invite the way a deep link does: connecting first, or asking to switch server. */
  | { readonly kind: "openInvite"; readonly invite: InviteLink }
  | { readonly kind: "approve"; readonly userCode: string }
  /** Connects to the server, asking first when another one is connected. */
  | { readonly kind: "connect"; readonly server: string }
  /** Stays on the scanner with a line saying why. */
  | { readonly kind: "say"; readonly message: string };

const say = (message: string): ScanAction => ({ kind: "say", message });

/**
 * What scanning `scanned` does at `place`. An invite opens wherever the phone stands. A device's
 * code is approved only by a session that may, on the server the device signs in to. A server's
 * address connects unless the phone is on it already.
 */
export const scanAction = (scanned: ScannedCode<InviteLink>, place: ScanPlace): ScanAction => {
  if (scanned.kind === "invite") return { kind: "openInvite", invite: scanned.invite };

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
