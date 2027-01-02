import { openExpoKeychains } from "@lar-media/mobile-core/expo-keychain";
import { groupsFor } from "@lar-media/mobile-core/keychains";
import type { Keychains } from "@lar-media/mobile-core/keychains";
import Constants from "expo-constants";

let opened: Keychains | null = null;

/** Opens Lar Movies TV's private and shared Apple keychain groups using `app.json` signing. */
export const appKeychains = (): Keychains => {
  opened ??= openExpoKeychains(
    groupsFor(
      Constants.expoConfig?.ios?.appleTeamId ?? null,
      Constants.expoConfig?.ios?.bundleIdentifier ?? null,
    ),
  );

  return opened;
};
