/**
 * The newer Lar release the server's daily check found, for the owner screens of every Lar iOS
 * app. Each app draws it in its own look.
 */
import { type ReleaseNotice, releaseNotice } from "@lar-media/contracts/release";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";

type UpdatesStatus = Awaited<ReturnType<PlatformSdk["core"]["server"]["updates"]["status"]>>;

/** The notice for what `core.server.updates.status` answered; null when it found nothing newer. */
export const noticeOf = (status: UpdatesStatus): ReleaseNotice | null => {
  const { server } = status;

  if (server === null || server.available === null) return null;

  return releaseNotice(server.available, server.install);
};

/**
 * The newer Lar release the server found, for an owner or admin. Null while it loads, when there
 * is none, while the check is off, and for anyone the server refuses it to.
 */
export const useReleaseNotice = (): ReleaseNotice | null => {
  const platform = usePlatform();
  const status = usePlatformQuery(platform.core.server.updates.status, {});

  return status.status === "success" ? noticeOf(status.data) : null;
};
