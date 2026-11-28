import type { ReactNode } from "react";
import { View } from "react-native";

import { Artwork } from "@/components/ui/artwork";
import { Text } from "@/components/ui/text";
import { fitsSideBySide } from "@/lib/layout";
import { useThemeLength } from "@/lib/theme-color";
import { useContentLayout } from "@/lib/window-layout";

export interface DetailHeaderProps {
  readonly art: { readonly url: string | null; readonly recyclingKey?: string };
  /** The mono line over the title, such as `1991 · TRIP-HOP · 9 SONGS · 45 MIN`. */
  readonly facts?: string;
  readonly title: string;
  /** While the page draws a pressed row's card and waits for its answer; VoiceOver hears it busy. */
  readonly busy?: boolean;
  /** The lines under the title, such as the album's artist. */
  readonly children?: ReactNode;
  /** What sits at the foot of the text, such as Play and Shuffle. */
  readonly actions: ReactNode;
}

/** The art beside the facts, title, the page's lines, and its actions. */
export function DetailHeader({
  art,
  facts,
  title,
  busy = false,
  children,
  actions,
}: DetailHeaderProps) {
  const { width, edge } = useContentLayout();
  const artSize = useThemeLength("--spacing-ios-240");
  const gap = useThemeLength("--spacing-8");
  const button = useThemeLength("--spacing-ios-160");
  const buttonGap = useThemeLength("--spacing-3");
  const text = 2 * button + buttonGap;
  const beside = fitsSideBySide(width, edge, { art: artSize, gap, text });

  return (
    <View className={beside ? "flex-row items-end gap-8 pt-2 pb-6" : "gap-6 pt-2 pb-6"}>
      <Artwork
        url={art.url}
        recyclingKey={art.recyclingKey}
        className="size-ios-240 shrink-0 rounded-lg"
      />
      <View className={beside ? "min-w-0 flex-1 gap-4" : "gap-4"}>
        <View className="gap-1">
          {facts === undefined ? null : (
            <Text variant="mono" tone="muted">
              {facts}
            </Text>
          )}
          <Text
            variant="display"
            accessibilityRole="header"
            accessibilityState={{ busy }}
            numberOfLines={2}
          >
            {title}
          </Text>
          {children}
        </View>
        {actions}
      </View>
    </View>
  );
}

/** The header's room while its page loads: the art's block, so the list doesn't jump. */
export function DetailHeaderPlaceholder() {
  return (
    <View className="pt-2 pb-6">
      <View className="size-ios-240 rounded-lg bg-art" />
    </View>
  );
}
