import * as Linking from "expo-linking";
import { router, usePathname } from "expo-router";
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

import { LINK_WAIT_MS, waitFor } from "@lar-media/mobile-core/link-wait";
import type { LinkWait } from "@lar-media/mobile-core/link-wait";
import { entryLinkStep, entryPath, linkIsFor, parseEntryLink } from "@/lib/entry-link";
import type { EntryLink } from "@/lib/entry-link";
import { describeConnectFailure, discoverServer } from "@lar-media/mobile-core/server";
import { displayHost, sameServer } from "@/lib/server";
import type { SettledPhase } from "@/lib/session-phase";
import { useConnection, useConnectionControls } from "@/session/connection";

/** A link waiting to open on its server's sign-in screens. */
interface HeldLink {
  readonly link: EntryLink;
}

/** What opening a link or a server's address takes, once the person agreed and the server answered. */
export type Opening =
  /** `apply` opens it: it keeps the link for its server's screens, and connects when it must. */
  | { readonly kind: "ready"; readonly apply: () => void }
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
 * Connect.
 */
export function EntryLinksProvider({ children }: { readonly children: ReactNode }) {
  const { connection, connect } = useConnectionControls();
  const [held, setHeld] = useState<HeldLink | null>(null);

  const setLink = useCallback((link: EntryLink) => {
    setHeld({ link });
  }, []);

  const latest = useRef(connection);

  useEffect(() => {
    latest.current = connection;
  }, [connection]);

  const open = useCallback(
    async (address: string | null, link: EntryLink | null): Promise<Opening> => {
      const from = latest.current;

      const keep = () => {
        if (link !== null) setLink(link);
      };

      if (address === null) {
        return {
          kind: "ready",
          apply: () => {
            keep();

            if (from === null) router.push("/connect");
          },
        };
      }

      if (from !== null && sameServer(address, from.mediaUrl))
        return { kind: "ready", apply: keep };

      if (from !== null && !(await askToSwitch(address, from.mediaUrl, link))) {
        return { kind: "cancelled" };
      }

      const result = await discoverServer(address);

      if (latest.current !== from) return { kind: "cancelled" };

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

    const opening = await opener.link(link);

    if (opening.kind === "ready") opening.apply();

    if (opening.kind === "failed") Alert.alert(opening.title, opening.message);
  });

  useEffect(() => {
    void Linking.getInitialURL().then(onUrl);
    const subscription = Linking.addEventListener("url", ({ url }) => void onUrl(url));

    return () => subscription.remove();
  }, []);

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
      opener,
    }),
    [held, setLink, opener],
  );

  return <PendingLinkContext value={pending}>{children}</PendingLinkContext>;
}

const SIGNED_IN = {
  invite: "You’re already signed in here, so this invite isn’t needed.",
  reset: "Sign out first, then open the reset link again.",
} as const satisfies Record<EntryLink["kind"], string>;

/**
 * Opens the waiting link by what the server says (`entryLinkStep`): on its signed-out screens, or
 * not at all for someone signed in, who is told why. A saved answer is not the server's, so the
 * link waits for the server's answer, however late, while the app is open. At `LINK_WAIT_MS` the
 * person is told once that the server isn't answering, with Forget as the way to give the link
 * up; a new link replaces it.
 */
export function OpenEntryLink({ phase }: { readonly phase: SettledPhase | null }) {
  const { held, drop, forget } = usePendingLink();
  const { mediaUrl } = useConnection();
  const pathname = usePathname();
  const [kept, setKept] = useState<LinkWait<HeldLink> | null>(null);
  const wait = held === null ? null : waitFor(kept, held);

  const counting =
    held !== null && wait !== null && !wait.waitedOut && entryLinkStep(phase, wait) === "wait";

  useEffect(() => {
    if (!counting) return undefined;

    const timer = setTimeout(() => {
      setKept((last) => ({ ...waitFor(last, held), waitedOut: true }));
    }, LINK_WAIT_MS);

    return () => clearTimeout(timer);
  }, [counting, held]);

  useEffect(() => {
    if (held === null) return;
    const { link } = held;

    if (!linkIsFor(link, mediaUrl)) {
      drop();

      return;
    }

    const current = waitFor(kept, held);

    switch (entryLinkStep(phase, current)) {
      case "open": {
        if (pathname === "/") return;

        drop();
        router.push(entryPath(link));

        return;
      }

      case "alreadySignedIn":
        drop();
        Alert.alert("Already signed in", SIGNED_IN[link.kind]);

        return;
      case "drop":
        drop();

        return;
      case "tell":
        setKept({ ...current, told: true });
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
      case "wait":
        return;
    }
  }, [held, phase, kept, mediaUrl, drop, forget, pathname]);

  return null;
}
