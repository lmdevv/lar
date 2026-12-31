import type { LucideIcon } from "lucide-react-native";
import type { ReactNode } from "react";
import { View } from "react-native";

import { Icon } from "./icon";
import { Text } from "./text";

export interface CalmStateProps {
  readonly icon: LucideIcon;
  readonly title: string;
  readonly body?: string;
  /** `Button`s, the primary one first. */
  readonly actions?: ReactNode;
}

/** Why a screen has nothing to show, and what to do about it. */
export function CalmState({ icon, title, body, actions }: CalmStateProps) {
  return (
    <View className="gap-8 pt-20">
      <View className="items-center gap-3">
        <Icon icon={icon} tone="muted" size="state" />
        <Text variant="heading" className="text-center" accessibilityRole="header">
          {title}
        </Text>
        {body === undefined ? null : (
          <Text tone="muted" className="text-center">
            {body}
          </Text>
        )}
      </View>
      {actions === undefined ? null : <View className="gap-3">{actions}</View>}
    </View>
  );
}
