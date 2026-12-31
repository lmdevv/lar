import { router, Stack } from "expo-router";
import { Pressable } from "react-native";

import { Avatar } from "@/components/ui/avatar";
import { useHeaderOptions } from "@/lib/header";
import { nameOf } from "@/lib/me";
import { useMe } from "@/session/session-phase";

function AccountButton() {
  const me = useMe();

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Account, ${nameOf(me)}`}
      onPress={() => router.push("/your-account")}
      className="size-11 items-center justify-center active:opacity-60"
    >
      <Avatar name={nameOf(me)} size="bar" />
    </Pressable>
  );
}

const accountItem = () => [
  { type: "custom" as const, element: <AccountButton />, hidesSharedBackground: true },
];

/** One tab's own stack, its first screen under a large title with the person's button beside it. */
export function TabStack({ title }: { readonly title: string }) {
  const header = useHeaderOptions();

  return (
    <Stack screenOptions={header}>
      <Stack.Screen
        name="index"
        options={{ title, headerLargeTitleEnabled: true, unstable_headerRightItems: accountItem }}
      />
    </Stack>
  );
}
