import {
  ConnectionProvider as CoreConnectionProvider,
  useConnection,
  useServer,
} from "@lar-media/mobile-core/connection";
import type { ReactNode } from "react";

import { appKeychains } from "@/lib/keychains";

export { useConnection, useServer };

/** Holds the app's server connection backed by the movies app's keychains. */
export function ConnectionProvider({ children }: { readonly children: ReactNode }) {
  return <CoreConnectionProvider keychains={appKeychains}>{children}</CoreConnectionProvider>;
}
