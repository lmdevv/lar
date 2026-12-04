import * as Linking from "expo-linking";
import { useEffect, useEffectEvent } from "react";
import { Alert } from "react-native";

import { parseInviteLink } from "@/lib/invite-link";

import { useLinkOpener } from "./link-opener";

/** Handles invite links that launch the app or arrive while it runs. Renders nothing. */
export function InviteLinks() {
  const opener = useLinkOpener();

  const open = useEffectEvent(async (url: string | null) => {
    const link = url === null ? null : parseInviteLink(url);

    if (link === null) return;

    const opening = await opener.invite(link);

    if (opening.kind === "ready") opening.apply();

    if (opening.kind === "failed") Alert.alert(opening.title, opening.message);
  });

  // Every opening counts, even of the same link twice, so this listens rather than reading the
  // latest URL.
  useEffect(() => {
    void Linking.getInitialURL().then(open);
    const subscription = Linking.addEventListener("url", ({ url }) => void open(url));

    return () => subscription.remove();
  }, []);

  return null;
}
