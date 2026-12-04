/**
 * The newer Lar release the server's daily check found, for the owner screens of every Lar iOS
 * app. Each app draws it in its own look.
 */
import { UPDATE_COMMANDS, releaseNotesUrl } from "@lar-media/contracts/release";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";

type UpdatesStatus = Awaited<ReturnType<PlatformSdk["core"]["server"]["updates"]["status"]>>;

/** A newer Lar release: its page with the notes, and the command that updates this install. */
export interface ReleaseNotice {
  readonly release: string;
  readonly notesUrl: string;
  /** None for an install that is neither the image nor the NixOS module. */
  readonly command: string | null;
}

/** The notice for what `core.server.updates.status` answered; null when it found nothing newer. */
export const noticeOf = (status: UpdatesStatus): ReleaseNotice | null => {
  const { server } = status;

  if (server === null || server.available === null) return null;

  return {
    release: server.available,
    notesUrl: releaseNotesUrl(server.available),
    command: UPDATE_COMMANDS[server.install],
  };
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
