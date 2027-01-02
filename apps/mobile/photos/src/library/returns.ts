import { returnsOf } from "@lar-media/photos-core/returns";
import type { OnConnection, OnReturn } from "@lar-media/photos-core/returns";
import { AppState } from "react-native";

/** Tells when the app is on the screen again. */
const followApp = (onReturn: () => void): (() => void) => {
  const watch = AppState.addEventListener("change", (state) => {
    if (state === "active") onReturn();
  });

  return () => watch.remove();
};

/** Tells of each return to the app, and of the server's return in reach. */
export const appReturns = (onConnection: OnConnection): OnReturn =>
  returnsOf(followApp, onConnection);
