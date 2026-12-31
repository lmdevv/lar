import type { ReactNode } from "react";
import { ScrollView, View } from "react-native";

/**
 * A screen's scrolling content under the native header, on a readable column, clear of the bars.
 * It must be the screen's first view: the large title collapses by its scroll.
 *
 * `hasFields` also keeps it clear of the keyboard. Only a screen with fields sets it: one that
 * appears as the last screen's keyboard leaves would stay scrolled under its header.
 */
export function Screen({
  children,
  hasFields = false,
}: {
  readonly children: ReactNode;
  readonly hasFields?: boolean;
}) {
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      automaticallyAdjustKeyboardInsets={hasFields}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="interactive"
      className="flex-1 bg-bg"
    >
      <View className="w-full max-w-readable gap-4 self-center px-5 pt-3 pb-10">{children}</View>
    </ScrollView>
  );
}
