import { describeFailure } from "@lar-media/mobile-core/failure";
import { groupsFor } from "@lar-media/mobile-core/keychains";
import { requireNativeModule } from "expo";
import Constants from "expo-constants";
import { Alert } from "react-native";

import type { Asked, Questions } from "@/lib/questions";

import { openPhone } from "./phone";
import type { PhotoSender } from "./phone";

const sender = requireNativeModule<PhotoSender>("PhotoSender");

/** The phone's one sender, and the session it keeps. */
export const phone = openPhone(
  sender,
  groupsFor(
    Constants.expoConfig?.ios?.appleTeamId ?? null,
    Constants.expoConfig?.ios?.bundleIdentifier ?? null,
  ),
);

const orAlert = (title: string, done: Promise<unknown>): void => {
  done.catch((cause: unknown) => Alert.alert(title, describeFailure(cause)));
};

/** Shows iOS's picker, and sends what the person picks. */
export const addPhotos = (): void => orAlert("Couldn’t add your photos", sender.pick());

export const tryAgain = (): void => orAlert("Couldn’t try again", sender.tryAgain());

/** Takes one photo out. */
export const removePhoto = (id: string): void =>
  orAlert("Couldn’t remove the photo", sender.drop([id]));

/** Forgets what is through. Nothing is lost if that fails: the sign only stays. */
export const clearDone = (): void => void sender.clearDone().catch(() => undefined);

/** Whether the person may leave the server or the session: asks them only when photos wait. */
export const agreesToLeave = async (
  { agrees }: Asked,
  title: string,
  action: string,
): Promise<boolean> => {
  const message = await phone.loss();

  return message === null || agrees({ title, message, action, style: "destructive" });
};

/** Empties the list of photos that failed. Asks the person only when one could still get there. */
export const clearFailed = ({ confirm }: Questions): Promise<void> =>
  confirm(async (asked) =>
    (await agreesToLeave(asked, "Clear the list?", "Clear"))
      ? () => orAlert("Couldn’t clear the list", sender.clear())
      : null,
  );

/** Ends what is on its way, once the person says so again: it has to be picked anew. */
export const askToStop = ({ confirm }: Questions): Promise<void> =>
  confirm(async ({ agrees }) =>
    (await agrees({
      title: "Stop uploading?",
      cancel: "Keep uploading",
      action: "Stop",
      style: "destructive",
    }))
      ? () => orAlert("Couldn’t stop", sender.stop())
      : null,
  );
