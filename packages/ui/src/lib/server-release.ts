/**
 * The Lar release this page was built from beside the one its server runs. The server is updated
 * under open tabs, so a tab offers a reload once the two differ, and never reloads by itself,
 * since a tab may be playing.
 */
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { usePlatformQuery } from "@lar-media/sdk/react";
import { useEffect, useSyncExternalStore } from "react";
import { toast } from "sonner";

import packageJson from "../../package.json" with { type: "json" };

/** The release this page was built from; `scripts/check-version.sh` keeps it equal to each app's. */
export const THIS_RELEASE: string = packageJson.version;

/** The one reload offer a page shows, so a later answer replaces it instead of adding another. */
const OFFER_ID = "lar-release";

/**
 * The reload offer's title while the server runs another release than this page, any difference
 * at all, since a reload always gets the build the server serves; null while they match and while
 * the server's release is unknown.
 */
export const reloadOffer = (server: string | undefined): string | null =>
  server === undefined || server === THIS_RELEASE ? null : `Lar ${server} is ready`;

/** The release the server last named, none before it answered. */
let serverRelease: string | undefined;

const listeners = new Set<() => void>();

/** Keeps `version` as the server's release, for the failure line and the release line. */
export const noteServerRelease = (version: string): void => {
  if (version === serverRelease) return;

  serverRelease = version;

  for (const listener of listeners) listener();
};

/** Whether the server last named another release than this page's. */
export const serverReleaseDiffers = (): boolean => reloadOffer(serverRelease) !== null;

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
};

const readServerRelease = (): string | undefined => serverRelease;

/** The server's release as the page last heard it, re-rendering when it changes. */
export const useServerRelease = (): string | undefined =>
  useSyncExternalStore(subscribe, readServerRelease, readServerRelease);

/**
 * Follows the server's release through `platform`'s public `core.server.info`, so guest pages
 * follow it too. While it differs from this page's, one persistent toast offers a reload; it moves
 * no focus, and goes away when the two match again. A failed or pending answer changes nothing.
 */
export const useReleaseOffer = (platform: PlatformSdk): void => {
  const info = usePlatformQuery(platform.core.server.info);
  const version = info.status === "success" ? info.data.version : undefined;

  useEffect(() => {
    if (version === undefined) return;

    noteServerRelease(version);

    const offer = reloadOffer(version);

    if (offer === null) {
      toast.dismiss(OFFER_ID);

      return;
    }

    toast(offer, {
      id: OFFER_ID,
      duration: Number.POSITIVE_INFINITY,
      closeButton: true,
      action: {
        label: "Reload",
        onClick: () => {
          window.location.reload();
        },
      },
    });
  }, [version]);
};
