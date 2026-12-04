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
import type { ServerConnection } from "@lar-media/mobile-core/server";
import { displayHost } from "@/lib/server";
import type { SettledPhase } from "@/lib/session-phase";
import { useConnection, useConnectionControls } from "@/session/connection";

/** A link waiting to open on its server's sign-in screens. */
interface HeldLink {
  readonly link: EntryLink;
}

/** The link waiting for its server, and the ways to set or drop it. */
interface PendingLink {
  readonly held: HeldLink | null;
  /** Keeps `link` to open once its server shows Sign in. */
  readonly hold: (link: EntryLink) => void;
  readonly drop: () => void;
  /** Drops `held` if it is still the waiting link, and leaves one that replaced it. */
  readonly forget: (held: HeldLink) => void;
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

const connectTo = async (
  server: string,
  connectedMeanwhile: () => boolean,
  connect: (connection: ServerConnection) => void,
): Promise<boolean> => {
  const result = await discoverServer(server);

  if (connectedMeanwhile()) return false;

  if (!result.ok) {
    Alert.alert("Can’t open this link", describeConnectFailure(result.failure));

    return false;
  }

  connect(result.connection);

  return true;
};

/** Listens for entry links for the whole app, connected or not. */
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

  const open = useEffectEvent(async (url: string | null) => {
    const opened = url === null ? null : parseEntryLink(url);

    if (opened === null) return;

    const current = latest.current;
    const server = opened.server;

    if (current !== null && linkIsFor(opened, current.mediaUrl)) {
      setLink(opened);

      return;
    }

    if (server === null) {
      setLink(opened);
      router.push("/connect");

      return;
    }

    if (current === null) {
      if (await connectTo(server, () => latest.current !== null, connect)) setLink(opened);

      return;
    }

    const switchServer = async () => {
      if (await connectTo(server, () => latest.current !== current, connect)) setLink(opened);
    };

    Alert.alert(
      "Link for another server",
      `This link is for ${server}. You’re connected to ${displayHost(current.mediaUrl)}.`,
      [
        { text: "Cancel", style: "cancel" },
        { text: "Switch server", onPress: () => void switchServer() },
      ],
    );
  });

  useEffect(() => {
    void Linking.getInitialURL().then(open);
    const subscription = Linking.addEventListener("url", ({ url }) => void open(url));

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
    }),
    [held, setLink],
  );

  return <PendingLinkContext value={pending}>{children}</PendingLinkContext>;
}

const SIGNED_IN = {
  invite: "You’re already signed in here, so this invite isn’t needed.",
  reset: "Sign out first, then open the reset link again.",
} as const satisfies Record<EntryLink["kind"], string>;

/** What a waiting link of each kind is called in the notice that the server isn't answering. */
const NAMED = {
  invite: "invite",
  reset: "reset link",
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
