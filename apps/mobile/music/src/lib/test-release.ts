import { followServer } from "@lar-media/mobile-core/server-release";
import type { ServerFollow } from "@lar-media/mobile-core/server-release";
import { closeServers, startServer } from "@lar-media/mobile-core/testing/local-server";
import { ProtocolError } from "@lar-media/sdk/effect";

/** The line for an answer this app can't read while its server runs a newer release. */
export const UPDATE_LINE = "Update Lar on this iPhone. Its server runs a newer version.";

/** The line for an answer this app can't read while the releases match: a bug. */
export const GENERIC_LINE = "Something went wrong. Try again.";

const following: Array<ServerFollow> = [];

/**
 * Follows a local server whose health check names `release`, as this app at 0.9.0 on an iPhone
 * does, and reads it once. `stopFollowing` lets go of every server followed.
 */
export const followRelease = async (release: string): Promise<void> => {
  const mediaUrl = await startServer({ "/api/health": JSON.stringify({ status: "ok", release }) });
  const followed = followServer(mediaUrl, { version: "0.9.0", device: "iPhone" });

  following.push(followed);
  await followed.refresh();
};

/** Stops every follow and server `followRelease` started. */
export const stopFollowing = (): void => {
  for (const followed of following.splice(0)) followed.stop();
  closeServers();
};

/** One answer from `operation` that this app can't read; each call is another answer. */
export const unreadableAnswer = (operation: string): ProtocolError =>
  new ProtocolError({
    operation,
    message: `Protocol error in ${operation}: the result does not match the contract`,
    cause: null,
  });
