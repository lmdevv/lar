import { SignInGate, useMobileSignIn, useSigningIn } from "@lar-media/mobile-core/sign-in-react";
import type { SignIns } from "@lar-media/mobile-core/sign-in-react";

import { useServer } from "./connection";
import { phoneFor } from "./phone";

export { SignInGate, useSigningIn };

export type { SignIns };

/** The sign-ins for the connected server. */
export const useSignIn = (): SignIns => {
  const { mediaUrl } = useServer();

  return useMobileSignIn(phoneFor(mediaUrl));
};
