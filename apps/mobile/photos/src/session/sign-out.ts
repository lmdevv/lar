import { usePlatform } from "@lar-media/sdk/react";

/**
 * Signs this app out, on the server and here. Only this app's session ends: the phone keeps its
 * grant for its other Lar apps, and this app asks for the password next (D59).
 */
export const useSignOut = (): (() => Promise<void>) => usePlatform().session.signOut;
