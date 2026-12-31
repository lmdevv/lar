import { NativeTabs } from "expo-router/native-tabs";

import { useThemeColor } from "@/lib/theme-color";

export default function TabsLayout() {
  const tint = useThemeColor("--color-accent-text");

  return (
    <NativeTabs minimizeBehavior="onScrollDown" tintColor={tint}>
      <NativeTabs.Trigger name="(photos)">
        <NativeTabs.Trigger.Icon sf={{ default: "photo", selected: "photo.fill" }} />
        <NativeTabs.Trigger.Label>Photos</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="albums">
        <NativeTabs.Trigger.Icon
          sf={{ default: "rectangle.stack", selected: "rectangle.stack.fill" }}
        />
        <NativeTabs.Trigger.Label>Albums</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
    </NativeTabs>
  );
}
