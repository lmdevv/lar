import { createAppEvents, reportUncaught } from "@lar-media/mobile-core/app-events";
import Constants from "expo-constants";
import { File, Paths } from "expo-file-system";
import { AppState, TurboModuleRegistry } from "react-native";
import type { TurboModule } from "react-native";

/** React Native's `SourceCode` module: the address the app's JavaScript was loaded from. */
interface SourceCode extends TurboModule {
  readonly getConstants: () => { readonly scriptURL: string };
}

const crashFile = new File(Paths.document, "app-events-crashes.json");

/**
 * This app's reporter of unexpected errors and crashes (`@lar-media/mobile-core/app-events`). It
 * reports every uncaught error and unhandled rejection from the moment this module loads, and
 * follows the app in and out of the background. It times no launches or screen opens.
 */
export const appEvents = createAppEvents({
  app: "photos",
  release: Constants.expoConfig?.version ?? "unknown",
  development: __DEV__,
  scriptUrl: TurboModuleRegistry.get<SourceCode>("SourceCode")?.getConstants().scriptURL ?? null,
  processStartedAt: null,
  startedInBackground: AppState.currentState === "background",
  crashes: {
    read: () => {
      try {
        return crashFile.exists ? crashFile.textSync() : null;
      } catch {
        return null;
      }
    },
    write: (contents) => {
      // A report that can't be written is lost; the app may be ending, so nothing else can run.
      try {
        crashFile.writeSync(contents);
      } catch {}
    },
  },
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
