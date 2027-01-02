import type { LucideIcon } from "lucide-react-native";
import { Pressable, View } from "react-native";

import { Icon } from "@/components/ui/icon";
import { Text } from "@/components/ui/text";

import { useBars } from "./use-bars";

/** Room between the notice and the tab bar. */
const OVER_TABS = 12;

/** A line over the bottom of the grid, for what is not as it should be while the grid is there. */
export function Notice({
  icon,
  text,
  action,
  bottom,
}: {
  readonly icon?: LucideIcon | null;
  readonly text: string;
  readonly action?: { readonly label: string; readonly onPress: () => void } | null;
  /** How far over the bottom of the screen it is; over the tab bar by itself. */
  readonly bottom?: number;
}) {
  const { foot } = useBars();

  return (
    <View
      pointerEvents="box-none"
      className="absolute inset-x-4 items-center"
      style={{ bottom: bottom ?? foot + OVER_TABS }}
    >
      <View
        accessibilityRole="alert"
        accessibilityLiveRegion="polite"
        className="min-h-11 flex-row items-center gap-2 rounded-pill bg-raised px-5 shadow-lg"
      >
        {icon === undefined || icon === null ? null : (
          <Icon icon={icon} tone="muted" size="inline" />
        )}
        <Text variant="label" className="shrink">
          {text}
        </Text>
        {action === undefined || action === null ? null : (
          <Pressable
            accessibilityRole="button"
            onPress={action.onPress}
            className="-mr-2 min-h-11 justify-center px-2 active:opacity-60"
          >
            <Text variant="label" tone="accent">
              {action.label}
            </Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}
