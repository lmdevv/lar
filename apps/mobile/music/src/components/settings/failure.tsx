import { useEffect } from "react";
import { AccessibilityInfo } from "react-native";

import { Text } from "@/components/ui/text";

/** Shows `message`, and tells VoiceOver once it appears; nothing when there is no failure. */
export function Failure({
  message,
  className,
}: {
  readonly message: string | null;
  readonly className?: string;
}) {
  useEffect(() => {
    if (message !== null) AccessibilityInfo.announceForAccessibility(message);
  }, [message]);

  if (message === null) return null;

  return (
    <Text
      variant="calloutMedium"
      tone="danger"
      className={className === undefined ? "pt-2" : `pt-2 ${className}`}
    >
      {message}
    </Text>
  );
}
