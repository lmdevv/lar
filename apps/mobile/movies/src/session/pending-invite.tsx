import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Alert } from "react-native";

import { sameServer } from "@/lib/invite-link";
import type { InviteLink } from "@/lib/invite-link";
import { displayHost } from "@/lib/local-network";

import { useConnection, useServer } from "./connection";
import { inviteStep } from "./invite-step";
import type { SettledPhase } from "./session-phase";

/** The pending invite and the way to change it. */
export interface PendingInvite {
  /** The invite for the connected server, a new value each time a link opens it, or null. */
  readonly link: InviteLink | null;
  /** The invite code for the connected server, or null. */
  readonly code: string | null;
  /** Keeps `link` to redeem on its server, or forgets the invite with null. */
  readonly setInvite: (link: InviteLink | null) => void;
}

const PendingInviteContext = createContext<PendingInvite | null>(null);

/** Holds the invite being redeemed for this launch. */
export function PendingInviteProvider({ children }: { readonly children: ReactNode }) {
  const { connection } = useConnection();
  const [invite, setInvite] = useState<InviteLink | null>(null);
  const [connectedTo, setConnectedTo] = useState(connection);

  // Disconnecting forgets the invite.
  if (connection !== connectedTo) {
    setConnectedTo(connection);

    if (connection === null) setInvite(null);
  }

  const link =
    invite !== null && connection !== null && sameServer(connection.mediaUrl, invite.server)
      ? invite
      : null;

  const value = useMemo(() => ({ link, code: link?.code ?? null, setInvite }), [link]);

  return <PendingInviteContext.Provider value={value}>{children}</PendingInviteContext.Provider>;
}

/**
 * The invite being redeemed.
 *
 * @throws When used outside `PendingInviteProvider`, a programming error.
 */
export const usePendingInvite = (): PendingInvite => {
  const invite = useContext(PendingInviteContext);

  if (invite === null)
    throw new Error("usePendingInvite must be used inside PendingInviteProvider");

  return invite;
};

/**
 * How long an invite waits for the server to say who is signed in: as long as a launch waits
 * before calling the server unavailable.
 */
const INVITE_WAIT_MS = 8000;

/**
 * Settles the pending invite by what the server says (`inviteStep`): the join screen shows it
 * while signed out, and it is dropped once someone is signed in, with a word why unless they just
 * joined with it. A saved answer is not the server's, so the invite waits for the server's, at
 * most `INVITE_WAIT_MS`, then says the server isn't answering.
 */
export const useSettleInvite = (phase: SettledPhase | null): void => {
  const { link, setInvite } = usePendingInvite();
  const { mediaUrl } = useServer();
  const [waitedOut, setWaitedOut] = useState<InviteLink | null>(null);
  const joining = useRef<InviteLink | null>(null);
  const waits = link !== null && inviteStep(phase, false, false) === "wait";

  useEffect(() => {
    if (!waits) return undefined;

    const timer = setTimeout(() => setWaitedOut(link), INVITE_WAIT_MS);

    return () => clearTimeout(timer);
  }, [waits, link]);

  useEffect(() => {
    if (link === null) return;

    switch (inviteStep(phase, waitedOut === link, joining.current === link)) {
      case "join":
        joining.current = link;

        return;
      case "joined":
        setInvite(null);

        return;
      case "alreadySignedIn":
        setInvite(null);
        Alert.alert("Already Signed In", "Sign out to accept this invite.");

        return;
      case "unanswered":
        setInvite(null);
        Alert.alert(
          "Can’t Open Invite",
          `${displayHost(mediaUrl)} isn’t answering. Open the invite again once it’s back.`,
        );

        return;
      case "wait":
        return;
    }
  }, [link, phase, waitedOut, setInvite, mediaUrl]);
};
