import { describeConnectFailure, discoverServer } from "@lar-media/mobile-core/server";
import type { ServerConnection } from "@lar-media/mobile-core/server";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { Alert } from "react-native";

import { sameServer } from "@/lib/invite-link";
import type { InviteLink } from "@/lib/invite-link";
import { displayHost } from "@lar-media/movies-core/local-network";

import { useConnection } from "./connection";
import { usePendingInvite } from "./pending-invite";

/** What opening a link takes, once the person agreed and the server answered. */
type Opening =
  /** `apply` opens it: it connects, or keeps the invite for the join screen. */
  | { readonly kind: "ready"; readonly apply: () => void }
  | { readonly kind: "failed"; readonly title: string; readonly message: string }
  /** The person kept the server they are on, or the app connected elsewhere meanwhile. */
  | { readonly kind: "cancelled" };

/** Opens invite links and server addresses, whether a deep link or a scanned QR code holds them. */
export interface LinkOpener {
  readonly invite: (link: InviteLink) => Promise<Opening>;
  readonly server: (address: string) => Promise<Opening>;
}

const askToSwitch = (to: string, from: string, invite: boolean): Promise<boolean> =>
  new Promise((resolve) => {
    const leave = `You’ll leave ${displayHost(from)}.`;

    Alert.alert(
      `Switch to ${displayHost(to)}?`,
      invite ? `This invite is for ${displayHost(to)}. ${leave}` : leave,
      [
        { text: "Cancel", style: "cancel", onPress: () => resolve(false) },
        { text: "Switch", onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });

/**
 * Opens a link the way an invite link that launches the app does. On the connected server it is
 * ready at once. For another server it asks to switch, and either way it finds the server before
 * anything changes, so a server that doesn't answer leaves the app where it was. `apply` then
 * keeps the invite and connects, leaving the server the app was on as Change Server does.
 */
export const useLinkOpener = (): LinkOpener => {
  const { connection, connect } = useConnection();
  const { setInvite } = usePendingInvite();
  const latest = useRef<ServerConnection | null>(connection);

  useEffect(() => {
    latest.current = connection;
  }, [connection]);

  const open = useCallback(
    async (address: string, code: string | null): Promise<Opening> => {
      const from = latest.current;

      if (from !== null && sameServer(from.mediaUrl, address)) {
        return {
          kind: "ready",
          apply: () => {
            if (code !== null) setInvite({ server: from.mediaUrl, code });
          },
        };
      }

      if (from !== null && !(await askToSwitch(address, from.mediaUrl, code !== null))) {
        return { kind: "cancelled" };
      }

      const result = await discoverServer(address);

      if (latest.current !== from) return { kind: "cancelled" };

      if (!result.ok) {
        return {
          kind: "failed",
          title: code === null ? "Can’t Connect" : "Can’t Open Invite",
          message: describeConnectFailure(result.failure),
        };
      }

      return {
        kind: "ready",
        apply: () => {
          if (code !== null) setInvite({ server: result.connection.mediaUrl, code });
          connect(result.connection);
        },
      };
    },
    [connect, setInvite],
  );

  return useMemo(
    () => ({
      invite: (link) => open(link.server, link.code),
      server: (address) => open(address, null),
    }),
    [open],
  );
};
