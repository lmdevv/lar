import { useSyncExternalStore } from "react";

import { useMe } from "@/session/session-phase";

import type { PhoneProgress } from "./progress";
import { phone } from "./uploads";

/** What `select` takes of how the uploads in the session on the screen go. */
const useProgress = <A>(select: (progress: PhoneProgress) => A): A => {
  const { sessionId } = useMe();

  return useSyncExternalStore(phone.subscribe, () => select(phone.progressIn(sessionId)));
};

/** How the uploads go. */
export const useUploads = (): PhoneProgress => useProgress((progress) => progress);

/** Whether there is anything to say of uploads, for what need not follow how far they are. */
export const useHasUploads = (): boolean => useProgress(({ total }) => total > 0);
