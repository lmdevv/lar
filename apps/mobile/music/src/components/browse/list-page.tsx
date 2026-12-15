import { FlashList } from "@shopify/flash-list";
import type { FlashListProps } from "@shopify/flash-list";
import { useState } from "react";
import type { ReactNode } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ContentScroll } from "@/components/ui/content-scroll";
import { NavBar } from "@/components/ui/nav-bar";
import type { NavBarProps } from "@/components/ui/nav-bar";

const BAR_HEIGHT = 64;

const VISIBLE_OVERFLOW = { overflow: "visible" } as const;

/**
 * Keeps touch-and-hold context menu lifts from clipping against a `FlashList`'s outer container
 * (`overflow: "hidden"`) or its inner `ScrollView` (`overflow: "scroll"`).
 */
export const UNCLIPPED_LIST_PROPS = {
  style: VISIBLE_OVERFLOW,
  overrideProps: { style: VISIBLE_OVERFLOW },
} as const;

export interface ListPageProps<Item> extends Omit<
  FlashListProps<Item>,
  "ListHeaderComponent" | "ListFooterComponent" | "overrideProps"
> {
  /** Null for a page that draws its own top over the list. */
  readonly bar: NavBarProps | null;
  /** What scrolls above the rows, such as a summary line or an album's hero. */
  readonly header?: ReactNode;
  /** What scrolls below the rows, such as an empty state. */
  readonly footer?: ReactNode;
}

export function ListPage<Item>({ bar, header, footer, style, ...list }: ListPageProps<Item>) {
  const insets = useSafeAreaInsets();
  const [measured, setBarHeight] = useState(insets.top + BAR_HEIGHT);
  const barHeight = bar === null ? 0 : measured;

  return (
    <ContentScroll>
      <FlashList
        {...list}
        {...UNCLIPPED_LIST_PROPS}
        style={style === undefined ? VISIBLE_OVERFLOW : [VISIBLE_OVERFLOW, style]}
        scrollIndicatorInsets={{ top: barHeight }}
        ListHeaderComponent={
          <>
            <View style={{ height: barHeight }} />
            {header}
          </>
        }
        ListFooterComponent={
          <>
            {footer}
            <View className="h-page-foot" />
          </>
        }
      />
      {bar === null ? null : (
        <View
          className="absolute inset-x-0 top-0"
          onLayout={(event) => setBarHeight(event.nativeEvent.layout.height)}
        >
          <NavBar {...bar} />
        </View>
      )}
    </ContentScroll>
  );
}
