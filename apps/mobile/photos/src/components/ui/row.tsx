import type { LucideIcon } from "lucide-react-native";
import { ChevronRight } from "lucide-react-native";
import { Pressable, View } from "react-native";

import { Icon } from "./icon";
import { Text } from "./text";

export interface RowProps {
  readonly icon: LucideIcon;
  readonly title: string;
  /** A muted line under the title. */
  readonly detail?: string;
  readonly tone?: "default" | "danger";
  readonly onPress?: () => void;
  /** Whether pressing opens a screen, which a chevron shows. */
  readonly opens?: boolean;
  readonly accessibilityHint?: string;
}

const BOX = "min-h-15 flex-row items-center gap-4 border-b border-hairline py-3";

/** A list row over a hairline; a button when it has `onPress`. */
export function Row({
  icon,
  title,
  detail,
  tone = "default",
  onPress,
  opens = false,
  accessibilityHint,
}: RowProps) {
  const label = detail === undefined ? title : `${title}, ${detail}`;

  const content = (
    <>
      <Icon icon={icon} tone={tone === "danger" ? "danger" : "muted"} />
      <View className="min-w-0 flex-1">
        <Text variant="bodyMedium" tone={tone}>
          {title}
        </Text>
        {detail === undefined ? null : (
          <Text variant="label" tone="muted">
            {detail}
          </Text>
        )}
      </View>
      {opens ? <Icon icon={ChevronRight} tone="muted" size="inline" /> : null}
    </>
  );

  // A disabled `Pressable` would read as dimmed.
  if (onPress === undefined) {
    return (
      <View accessible accessibilityLabel={label} className={BOX}>
        {content}
      </View>
    );
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={accessibilityHint}
      onPress={onPress}
      className={`${BOX} active:opacity-60`}
    >
      {content}
    </Pressable>
  );
}
