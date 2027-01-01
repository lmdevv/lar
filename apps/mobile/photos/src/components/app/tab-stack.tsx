import { router, Stack } from "expo-router";

import { SYSTEM_GLASS, useHeaderOptions } from "@/lib/header";
import { can, nameOf } from "@/lib/me";
import { useThemeColor } from "@/lib/theme-color";
import { useMe } from "@/session/session-phase";
import { UploadSign } from "@/upload/upload-sign";
import { addPhotos } from "@/upload/uploads";
import { useHasUploads } from "@/upload/use-uploads";

/** The one view of the app's own in the bar, since none of iOS's buttons shows how far something is. */
const signItem = { type: "custom", element: <UploadSign /> } as const;

const addItem = {
  type: "button",
  label: "Add photos",
  icon: { type: "sfSymbol", name: "plus" },
  onPress: addPhotos,
} as const;

/**
 * The button that opens the person's account. It is a button of iOS's own bar: a tap on a view of
 * the app's there is a tap on the bar as well, and that scrolls the screen to its top.
 */
const useAccountItem = () => {
  const name = nameOf(useMe());
  const accent = useThemeColor("--color-accent");

  return {
    type: "button",
    label: "",
    // A glass bar fills a circle around the person, and an older one draws the symbol alone.
    icon: { type: "sfSymbol", name: SYSTEM_GLASS ? "person.fill" : "person.crop.circle.fill" },
    variant: "prominent",
    tintColor: accent,
    accessibilityLabel: `Account, ${name}`,
    onPress: () => router.push("/your-account"),
  } as const;
};

/**
 * One tab's own stack, its first screen under a large title, with the uploads, the +, and the
 * person's button beside it.
 */
export function TabStack({ title }: { readonly title: string }) {
  const header = useHeaderOptions();
  const canAdd = can(useMe(), "add");
  const hasUploads = useHasUploads();
  const accountItem = useAccountItem();

  const items = () => [
    ...(hasUploads ? [signItem] : []),
    ...(canAdd ? [addItem] : []),
    accountItem,
  ];

  return (
    <Stack screenOptions={header}>
      <Stack.Screen
        name="index"
        options={{ title, headerLargeTitleEnabled: true, unstable_headerRightItems: items }}
      />
    </Stack>
  );
}
