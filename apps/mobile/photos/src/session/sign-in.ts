import { useMobileSignIn } from "@lar-media/mobile-core/sign-in-react";
import type { SignIns } from "@lar-media/mobile-core/sign-in-react";

import { appKeychains } from "@/lib/keychains";
import { deviceName } from "@/lib/this-device";

import { useConnection } from "./connection";

/** The sign-ins for the connected server, on this phone's keychains. */
export const useSignIn = (): SignIns => {
  const { mediaUrl } = useConnection();
  const { own, shared } = appKeychains();

  return useMobileSignIn({ own, shared, server: mediaUrl, deviceName: deviceName() });
};
