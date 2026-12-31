import { useEffect } from "react";
import { AccessibilityInfo } from "react-native";

import { Text } from "./text";

/** Shows `message`, and tells VoiceOver once it appears; nothing when there is no failure. */
export function Failure({ message }: { readonly message: string | null }) {
  useEffect(() => {
    if (message !== null) AccessibilityInfo.announceForAccessibility(message);
  }, [message]);

  return message === null ? null : <Text tone="danger">{message}</Text>;
}
