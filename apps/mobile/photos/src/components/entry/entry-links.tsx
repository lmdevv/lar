import * as Linking from "expo-linking";
import { router, useSegments } from "expo-router";
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";
import { Alert } from "react-native";

import { describeFailure } from "@lar-media/mobile-core/failure";
import { signedInChoice } from "@lar-media/mobile-core/invite-choice";
import type { SignedInChoice } from "@lar-media/mobile-core/invite-choice";
import { LINK_WAIT_MS, waitFor } from "@lar-media/mobile-core/link-wait";
import type { LinkWait } from "@lar-media/mobile-core/link-wait";
import {
  describeConnectFailure,
  discoverServer,
  displayHost,
  sameServer,
} from "@lar-media/mobile-core/server";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";

import { entryLinkStep, entryPath, parseEntryLink } from "@/lib/entry-link";
import type { EntryLink } from "@/lib/entry-link";
import type { SettledPhase } from "@/lib/session-phase";
import { useConnection, useConnectionControls } from "@/session/connection";
import { useSignOut } from "@/session/sign-out";

/** A link waiting to open on its server's sign-in screens. */
interface HeldLink {
  readonly link: EntryLink;
}

/** What opening a link or a server's address takes, once the person agreed and the server answered. */
export type Opening =
  /**
   * `apply` opens it: it keeps the link for its server's screens, and connects when `connects`,
   * which replaces every screen on show.
   */
  | { readonly kind: "ready"; readonly apply: () => void; readonly connects: boolean }
  | { readonly kind: "failed"; readonly title: string; readonly message: string }
  /** The person kept the server they are on, or the app connected elsewhere meanwhile. */
  | { readonly kind: "cancelled" };

/** Opens invite and reset links and servers' addresses, from a deep link or a scanned QR code. */
export interface LinkOpener {
  readonly link: (link: EntryLink) => Promise<Opening>;
  readonly server: (address: string) => Promise<Opening>;
}

/** The link waiting for its server, and the ways to set, drop, or open one. */
interface PendingLink {
  readonly held: HeldLink | null;
  /** Keeps `link` to open once its server shows Sign in. */
  readonly hold: (link: EntryLink) => void;
  readonly drop: () => void;
  /** Drops `held` if it is still the waiting link, and leaves one that replaced it. */
  readonly forget: (held: HeldLink) => void;
  /**
   * The link the person signed in agreed to sign out for, until another link is held. Once it
   * opens, a sign-in invite signs in at once.
   */
  readonly agreed: HeldLink | null;
  /** Notes that the person signed in agreed to sign out for `held`. */
  readonly agree: (held: HeldLink) => void;
  readonly opener: LinkOpener;
}

const PendingLinkContext = createContext<PendingLink | null>(null);

const usePendingLink = (): PendingLink => {
  const pending = use(PendingLinkContext);

  if (pending === null) throw new Error("usePendingLink needs EntryLinksProvider above it");

  return pending;
};

/**
 * Keeps a link to open once its server shows Sign in, for Connect when the typed address is a
 * pasted invite or reset link.
 */
export const useHoldEntryLink = (): ((link: EntryLink) => void) => usePendingLink().hold;

/** Opens links and servers' addresses the way a link that launches the app does. */
export const useLinkOpener = (): LinkOpener => usePendingLink().opener;

/**
 * Whether the person signed in before agreed to switch to the sign-in invite `code`, so its screen
 * signs in at once instead of asking again.
 */
export const useAgreedToSignIn = (code: string): boolean => {
  const { agreed } = usePendingLink();

  return agreed !== null && agreed.link.kind === "invite" && agreed.link.secret === code;
};

/** What a waiting link of each kind is called in the notices about it. */
const NAMED = {
  invite: "invite",
  reset: "reset link",
} as const satisfies Record<EntryLink["kind"], string>;

const askToSwitch = (to: string, from: string, link: EntryLink | null): Promise<boolean> =>
  new Promise((resolve) => {
    const leave = `You’ll leave ${displayHost(from)}.`;

    Alert.alert(
      `Switch to ${displayHost(to)}?`,
      link === null ? leave : `This ${NAMED[link.kind]} is for ${displayHost(to)}. ${leave}`,
      [
        { text: "Cancel", style: "cancel", onPress: () => resolve(false) },
        { text: "Switch", onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });

/**
 * Listens for entry links for the whole app, connected or not, and opens them and scanned codes
 * alike. A link for the connected server is ready at once. For another server it asks to switch,
 * and either way it finds the server before anything changes, so a server that doesn't answer
 * leaves the app where it was. A link that names no server opens on the connected one, or on
 * Connect. A link that launches the app comes before the server it would join by itself.
 */
export function EntryLinksProvider({ children }: { readonly children: ReactNode }) {
  const { connection, joining, connect, openFirst } = useConnectionControls();
  const [held, setHeld] = useState<HeldLink | null>(null);
  const [agreed, setAgreed] = useState<HeldLink | null>(null);

  const setLink = useCallback((link: EntryLink) => {
    setHeld({ link });
    setAgreed(null);
  }, []);

  const latest = useRef({ connection, joining });

  useEffect(() => {
    latest.current = { connection, joining };
  }, [connection, joining]);

  const open = useCallback(
    async (address: string | null, link: EntryLink | null): Promise<Opening> => {
      const { connection: from, joining: joins } = latest.current;

      const keep = () => {
        if (link !== null) setLink(link);
      };

      if (address === null) {
        return {
          kind: "ready",
          apply: () => {
            keep();

            if (from === null && !joins) router.push("/connect");
          },
          connects: false,
        };
      }

      if (from !== null && sameServer(address, from.mediaUrl)) {
        return { kind: "ready", apply: keep, connects: false };
      }

      if (from !== null && !(await askToSwitch(address, from.mediaUrl, link))) {
        return { kind: "cancelled" };
      }

      const result = await discoverServer(address);

      if (latest.current.connection !== from) return { kind: "cancelled" };

      if (!result.ok) {
        return {
          kind: "failed",
          title: link === null ? "Can’t connect" : "Can’t open this link",
          message: describeConnectFailure(result.failure),
        };
      }

      return {
        kind: "ready",
        apply: () => {
          keep();
          connect(result.connection);
        },
        connects: true,
      };
    },
    [connect, setLink],
  );

  const opener = useMemo<LinkOpener>(
    () => ({
      link: (link) => open(link.server, link),
      server: (address) => open(address, null),
    }),
    [open],
  );

  const onUrl = useEffectEvent(async (url: string | null) => {
    const link = url === null ? null : parseEntryLink(url);

    if (link === null) return;

    await openFirst(async () => {
      const opening = await opener.link(link);

      if (opening.kind === "ready") opening.apply();

      if (opening.kind === "failed") Alert.alert(opening.title, opening.message);
    });
  });

  useEffect(() => {
    // The app joins no server before it knows whether a link launched it.
    void openFirst(async () => onUrl(await Linking.getInitialURL()));
    const subscription = Linking.addEventListener("url", ({ url }) => void onUrl(url));

    return () => subscription.remove();
  }, [openFirst]);

  const pending = useMemo(
    () => ({
      held,
      hold: setLink,
      drop: () => {
        setHeld(null);
      },
      forget: (gone: HeldLink) => {
        setHeld((current) => (current === gone ? null : current));
      },
      agreed,
      agree: setAgreed,
      opener,
    }),
    [held, setLink, agreed, opener],
  );

  return <PendingLinkContext value={pending}>{children}</PendingLinkContext>;
}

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
 * in or to someone new, signing them out first, or why it can't open. `settle` is called once,
 * with whether they agreed.
 */
const ask = (
  username: string,
  choice: Exclude<SignedInChoice, { readonly kind: "wait" }>,
  settle: (agreed: boolean) => void,
) => {
  switch (choice.kind) {
    case "same":
      Alert.alert("Already signed in", `You’re signed in as ${username}.`);
      settle(false);

      return;
    case "ended":
      Alert.alert(choice.expired ? "Invite expired" : "Invite not valid", "Ask for a new invite.");
      settle(false);

      return;
    case "failed":
      Alert.alert("Can’t open invite", describeFailure(choice.cause));
      settle(false);

      return;
    case "switch":
      confirm(
        choice.to === null ? "Join as someone new?" : `Sign in as ${choice.to}?`,
        `This signs ${username} out of Lar Photos.`,
        choice.to === null ? "Continue" : "Sign in",
        () => settle(true),
        () => settle(false),
      );
  }
};

/**
 * Opens the waiting link by what the server says (`entryLinkStep`): on its signed-out screens,
 * once they show.
 * Someone signed in is asked about an invite (`signedInChoice`), and agreeing signs them out, so
 * its screen opens next and a sign-in invite signs in at once; a reset link tells them to sign out
 * first. A saved answer is not the server's, so the link waits for the server's answer, however
 * late, while the app is open. At `LINK_WAIT_MS` the person is told once that the server isn't
 * answering, with Forget as the way to give the link up; a new link replaces it.
 */
export function OpenEntryLink({ phase }: { readonly phase: SettledPhase | null }) {
  const { held, drop, forget, agreed, agree } = usePendingLink();
  const { mediaUrl } = useConnection();
  const platform = usePlatform();
  const signOut = useSignOut();
  // The stack shows the signed-out screens, in the `(entry)` group, only after it moved off the
  // last phase's; a link pushed before then is lost in that move.
  const onEntry = useSegments()[0] === "(entry)";
  const [kept, setKept] = useState<LinkWait<HeldLink> | null>(null);
  const asked = useRef<HeldLink | null>(null);
  const wait = held === null ? null : waitFor(kept, held);
  const step = wait === null ? null : entryLinkStep(phase, wait, mediaUrl, agreed === held);

  const invite =
    held !== null && held.link.kind === "invite" && step === "signedIn" ? held.link.secret : null;

  const lookup = usePlatformQuery(
    platform.core.accounts.invites.lookup,
    ...(invite === null ? (["skip"] as const) : ([{ code: invite }] as const)),
  );

  const me = phase !== null && "me" in phase ? phase.me : null;

  const choice = me === null ? null : signedInChoice(me.username, lookup);
  const counting = held !== null && wait !== null && !wait.waitedOut && step === "wait";

  useEffect(() => {
    if (!counting) return undefined;

    const timer = setTimeout(() => {
      setKept((last) => ({ ...waitFor(last, held), waitedOut: true }));
    }, LINK_WAIT_MS);

    return () => clearTimeout(timer);
  }, [counting, held]);

  useEffect(() => {
    if (held === null || wait === null) return;
    const { link } = held;

    switch (step) {
      case "open": {
        if (!onEntry) return;

        drop();
        router.push(entryPath(link));

        return;
      }

      case "signedIn":
        if (link.kind === "reset") {
          drop();
          Alert.alert("Already signed in", "Sign out first, then open the reset link again.");

          return;
        }

        if (me === null || choice === null || choice.kind === "wait" || asked.current === held) {
          return;
        }

        asked.current = held;
        ask(me.username, choice, (yes) => {
          if (!yes) {
            forget(held);

            return;
          }

          agree(held);
          signOut().catch((cause: unknown) => {
            Alert.alert("Couldn’t sign out", describeFailure(cause));
            forget(held);
          });
        });

        return;
      case "drop":
        drop();

        return;
      case "tell":
        setKept({ ...wait, told: true });
        Alert.alert(
          "Server isn’t answering",
          `This ${NAMED[link.kind]} opens once ${displayHost(mediaUrl)} answers.`,
          [
            {
              text: `Forget ${NAMED[link.kind]}`,
              style: "destructive",
              onPress: () => forget(held),
            },
            { text: "OK", style: "cancel" },
          ],
        );

        return;
      case "signingOut":
      case "wait":
      case null:
        return;
    }
  }, [held, wait, step, me, choice, mediaUrl, drop, forget, agree, signOut, onEntry]);

  return null;
}
