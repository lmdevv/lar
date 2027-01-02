import {
  createAppEvents,
  keychainCrashFile,
  reportUncaught,
} from "@lar-media/mobile-core/app-events";
import Constants from "expo-constants";
import { AppState, TurboModuleRegistry } from "react-native";
import type { TurboModule } from "react-native";

import { appKeychains } from "@/lib/keychains";

/** React Native's `SourceCode` module: the address the app's JavaScript was loaded from. */
interface SourceCode extends TurboModule {
  readonly getConstants: () => { readonly scriptURL: string };
}

/**
 * This app's reporter of unexpected errors and crashes (`@lar-media/mobile-core/app-events`).
 * It reports every uncaught error and unhandled rejection from the moment this module loads,
 * keeps saved crashes in the app's own keychain, and follows the app in and out of the background.
 */
export const appEvents = createAppEvents({
  platform: "tvos",
  app: "movies",
  release: Constants.expoConfig?.version ?? "unknown",
  development: __DEV__,
  scriptUrl: TurboModuleRegistry.get<SourceCode>("SourceCode")?.getConstants().scriptURL ?? null,
  processStartedAt: null,
  startedInBackground: AppState.currentState === "background",
  crashes: keychainCrashFile(() => appKeychains().own),
  monotonicNow: () => performance.now(),
  wallNow: Date.now,
  schedule: (ms, run) => {
    const timer = setTimeout(run, ms);

    return () => clearTimeout(timer);
  },
});

reportUncaught(appEvents, {
  errorUtils: ErrorUtils,
  hermes: typeof HermesInternal === "undefined" ? null : HermesInternal,
  development: __DEV__,
});

AppState.addEventListener("change", appEvents.appStateChanged);

appEvents.landed("elsewhere");
