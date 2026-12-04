import { LINK_WAIT_MS, waitFor } from "@lar-media/mobile-core/link-wait";
import type { LinkWait } from "@lar-media/mobile-core/link-wait";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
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
  /** Forgets `link` if it is still the pending invite, and leaves one that replaced it. */
  readonly forget: (link: InviteLink) => void;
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

  const forget = useCallback((gone: InviteLink) => {
    setInvite((current) => (current === gone ? null : current));
  }, []);

  const value = useMemo(
    () => ({ link, code: link?.code ?? null, setInvite, forget }),
    [link, forget],
  );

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
 * Settles the pending invite by what the server says (`inviteStep`): the join screen shows it
 * while signed out, and it is dropped once someone is signed in, with a word why unless they just
 * joined with it. A saved answer is not the server's, so the invite waits for the server's answer,
 * however late, while the app is open. At `LINK_WAIT_MS` the person is told once that the server
 * isn't answering, with Forget Invite as the way to give it up; a new link replaces it.
 */
export const useSettleInvite = (phase: SettledPhase | null): void => {
  const { link, forget, setInvite } = usePendingInvite();
  const { mediaUrl } = useServer();
  const [kept, setKept] = useState<LinkWait<InviteLink> | null>(null);
  const joining = useRef<InviteLink | null>(null);
  const wait = link === null ? null : waitFor(kept, link);

  const counting =
    link !== null && wait !== null && !wait.waitedOut && inviteStep(phase, wait, false) === "wait";

  useEffect(() => {
    if (!counting) return undefined;

    const timer = setTimeout(() => {
      setKept((last) => ({ ...waitFor(last, link), waitedOut: true }));
    }, LINK_WAIT_MS);

    return () => clearTimeout(timer);
  }, [counting, link]);

  useEffect(() => {
    if (link === null) return;

    const current = waitFor(kept, link);

    switch (inviteStep(phase, current, joining.current === link)) {
      case "tell":
        setKept({ ...current, told: true });
        Alert.alert(
          "Server Isn’t Answering",
          `This invite opens once ${displayHost(mediaUrl)} answers.`,
          [
            { text: "Forget Invite", style: "destructive", onPress: () => forget(link) },
            { text: "OK", style: "cancel" },
          ],
        );

        return;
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
      case "wait":
        return;
    }
  }, [link, phase, kept, forget, setInvite, mediaUrl]);
};
