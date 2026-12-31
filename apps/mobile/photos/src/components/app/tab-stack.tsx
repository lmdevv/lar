import { router, Stack } from "expo-router";
import type { NativeStackNavigationOptions } from "expo-router";

import { SYSTEM_GLASS, useHeaderOptions } from "@/lib/header";
import { nameOf } from "@/lib/me";
import { useThemeColor } from "@/lib/theme-color";
import { useMe } from "@/session/session-phase";

/**
 * The button that opens the person's account. It is a button of iOS's own bar: a tap on a view of
 * the app's there is a tap on the bar as well, and that scrolls the screen to its top.
 */
const useAccountButton = (): Pick<NativeStackNavigationOptions, "unstable_headerRightItems"> => {
  const name = nameOf(useMe());
  const accent = useThemeColor("--color-accent");

  return {
    unstable_headerRightItems: () => [
      {
        type: "button",
        label: "",
        // A glass bar fills a circle around the person, and an older one draws the symbol alone.
        icon: { type: "sfSymbol", name: SYSTEM_GLASS ? "person.fill" : "person.crop.circle.fill" },
        variant: "prominent",
        tintColor: accent,
        accessibilityLabel: `Account, ${name}`,
        onPress: () => router.push("/your-account"),
      },
    ],
  };
};

/** One tab's own stack, its first screen under a large title with the account button beside it. */
export function TabStack({ title }: { readonly title: string }) {
  const header = useHeaderOptions();
  const account = useAccountButton();

  return (
    <Stack screenOptions={header}>
      <Stack.Screen name="index" options={{ title, headerLargeTitleEnabled: true, ...account }} />
    </Stack>
  );
}
