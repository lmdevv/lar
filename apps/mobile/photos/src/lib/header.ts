import type { NativeStackNavigationOptions } from "expo-router";
import { Platform } from "react-native";

import { useThemeColor } from "./theme-color";

/** From iOS 26 the system draws its own glass bar; an older one gets the blur it had. */
export const SYSTEM_GLASS = Number.parseInt(String(Platform.Version), 10) >= 26;

/** The native header every stack of the app uses, in the app's type and colors. */
export const useHeaderOptions = (): NativeStackNavigationOptions => {
  const background = useThemeColor("--color-bg");
  const color = useThemeColor("--color-text");

  const options: NativeStackNavigationOptions = {
    headerTransparent: true,
    headerShadowVisible: false,
    headerTintColor: color,
    headerBackButtonDisplayMode: "minimal",
    headerTitleStyle: { fontFamily: "InterTight-SemiBold", color },
    headerLargeTitleStyle: { fontFamily: "InterTight-ExtraBold", color },
    contentStyle: { backgroundColor: background },
  };

  return SYSTEM_GLASS ? options : { ...options, headerBlurEffect: "systemChromeMaterial" };
};
