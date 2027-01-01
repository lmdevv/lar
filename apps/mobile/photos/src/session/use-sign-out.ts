import { usePlatform } from "@lar-media/sdk/react";

import { phone } from "@/upload/uploads";

import { signOutOf } from "./sign-out";

/** Signs this app out, and forgets the photos it has on their way. */
export const useSignOut = (): (() => Promise<void>) => {
  const { session } = usePlatform();

  return () => signOutOf(phone, session);
};
