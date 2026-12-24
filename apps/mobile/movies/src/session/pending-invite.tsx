import { describeFailure } from "@lar-media/mobile-core/failure";
import { signedInChoice } from "@lar-media/mobile-core/invite-choice";
import type { SignedInChoice } from "@lar-media/mobile-core/invite-choice";
import { LINK_WAIT_MS, waitFor } from "@lar-media/mobile-core/link-wait";
import type { LinkWait } from "@lar-media/mobile-core/link-wait";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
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
import { displayHost } from "@lar-media/movies-core/local-network";

import { useConnection, useServer } from "./connection";
import { inviteStep } from "./invite-step";
import type { InviteProgress } from "./invite-step";
import type { SettledPhase } from "./session-phase";
import { useSignOut } from "./viewer";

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
  /**
   * True once the person signed in agreed to sign out for `link`, so the join screen signs in with
   * a sign-in invite at once.
   */
  readonly switching: boolean;
  /** Notes that the person signed in agreed to sign out for `link`. */
  readonly agreeToSwitch: (link: InviteLink) => void;
}

const PendingInviteContext = createContext<PendingInvite | null>(null);

/** Holds the invite being redeemed for this launch. */
export function PendingInviteProvider({ children }: { readonly children: ReactNode }) {
  const { connection } = useConnection();
  const [invite, setInvite] = useState<InviteLink | null>(null);
  const [switchingFor, setSwitchingFor] = useState<InviteLink | null>(null);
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
    () => ({
      link,
      code: link?.code ?? null,
      setInvite,
      forget,
      switching: link !== null && switchingFor === link,
      agreeToSwitch: setSwitchingFor,
    }),
    [link, forget, switchingFor],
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

const confirm = (
  title: string,
  message: string,
  action: string,
  onConfirm: () => void,
  onCancel: () => void,
) =>
  Alert.alert(
    title,
    message,
    [
      { text: "Cancel", style: "cancel", onPress: onCancel },
      { text: action, onPress: onConfirm },
    ],
    { cancelable: true, onDismiss: onCancel },
  );

/**
 * Asks the signed-in `username` about an invite as `choice` says: to switch to the person it signs
 * in or to someone new, signing them out first, or why it can't open. `settle` drops the invite
 * with null, keeps it once they agree to switch, and is called once.
 */
const ask = (
  username: string,
  choice: Exclude<SignedInChoice, { readonly kind: "wait" }>,
  settle: (agreed: boolean) => void,
) => {
  switch (choice.kind) {
    case "same":
      Alert.alert("Already Signed In", `You’re signed in as ${username}.`);
      settle(false);

      return;
    case "ended":
      Alert.alert(choice.expired ? "Invite Expired" : "Invite Not Valid", "Ask for a new invite.");
      settle(false);

      return;
    case "failed":
      Alert.alert("Can’t Open Invite", describeFailure(choice.cause));
      settle(false);

      return;
    case "switch":
      confirm(
        choice.to === null ? "Join as Someone New?" : `Sign In as ${choice.to}?`,
        `This signs ${username} out and removes ${username}’s downloads from this iPhone.`,
        choice.to === null ? "Continue" : "Sign In",
        () => settle(true),
        () => settle(false),
      );
  }
};

/**
 * Settles the pending invite by what the server says (`inviteStep`): the join screen shows it
 * while signed out. Someone signed in is asked about it (`signedInChoice`), and agreeing signs
 * them out, so the join screen shows it next and signs in with a sign-in invite at once. It is
 * dropped once someone joined with it. A saved answer is not the server's, so the invite waits for
 * the server's answer, however late, while the app is open. At `LINK_WAIT_MS` the person is told
 * once that the server isn't answering, with Forget Invite as the way to give it up; a new link
 * replaces it.
 */
export const useSettleInvite = (phase: SettledPhase | null): void => {
  const { link, switching, forget, setInvite, agreeToSwitch } = usePendingInvite();
  const { mediaUrl } = useServer();
  const platform = usePlatform();
  const signOut = useSignOut();
  const [kept, setKept] = useState<LinkWait<InviteLink> | null>(null);
  const [joining, setJoining] = useState<InviteLink | null>(null);
  const asked = useRef<InviteLink | null>(null);
  const wait = link === null ? null : waitFor(kept, link);

  const progress: InviteProgress =
    link !== null && joining === link ? "joining" : switching ? "switching" : "new";

  const step = link === null || wait === null ? null : inviteStep(phase, wait, progress);

  const lookup = usePlatformQuery(
    platform.core.accounts.invites.lookup,
    ...(link === null || step !== "signedIn" ? (["skip"] as const) : [{ code: link.code }]),
  );

  const me = phase?.kind === "ready" || phase?.kind === "setup" ? phase.me : null;
  const choice = me === null ? null : signedInChoice(me.username, lookup);
  const counting = link !== null && wait !== null && !wait.waitedOut && step === "wait";

  useEffect(() => {
    if (!counting) return undefined;

    const timer = setTimeout(() => {
      setKept((last) => ({ ...waitFor(last, link), waitedOut: true }));
    }, LINK_WAIT_MS);

    return () => clearTimeout(timer);
  }, [counting, link]);

  useEffect(() => {
    if (link === null || wait === null) return;

    switch (step) {
      case "tell":
        setKept({ ...wait, told: true });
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
        if (joining !== link) setJoining(link);

        return;
      case "joined":
        setInvite(null);

        return;
      case "noOwner":
        setInvite(null);
        Alert.alert("Can’t Open Invite", `${displayHost(mediaUrl)} has no owner yet.`);

        return;
      case "signedIn":
        if (me === null || choice === null || choice.kind === "wait" || asked.current === link) {
          return;
        }

        asked.current = link;
        ask(me.username, choice, (agreed) => {
          if (!agreed) {
            forget(link);

            return;
          }

          agreeToSwitch(link);
          signOut().catch((cause: unknown) => {
            Alert.alert("Couldn’t Sign Out", describeFailure(cause));
            forget(link);
          });
        });

        return;
      case "signingOut":
      case "wait":
      case null:
        return;
    }
  }, [link, wait, step, joining, me, choice, forget, setInvite, agreeToSwitch, signOut, mediaUrl]);
};
