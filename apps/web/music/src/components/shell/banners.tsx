import { usePlayer } from "@lar-media/player/react";
import type { ConnectionState } from "@lar-media/sdk/promise";
import { usePlatform } from "@lar-media/sdk/react";
import { useEffect, useState } from "react";

import { plural } from "@/lib/format";

const BANNER =
  "flex min-h-row shrink-0 flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-border bg-bg px-6 py-2 lg:px-12";

/** Reports a lost library connection or an unreachable media service above the main column. */
export function ConnectionBanners() {
  const platform = usePlatform();
  const player = usePlayer();
  const [connection, setConnection] = useState<ConnectionState | null>(null);

  useEffect(() => {
    const stop = platform.onConnection(setConnection);

    return () => {
      void stop();
    };
  }, [platform]);

  if (connection?.connected === false) {
    return (
      <div role="status" className={BANNER}>
        <span aria-hidden className="size-2 shrink-0 rounded-full bg-danger" />
        <span className="font-sans text-sm/xs font-medium text-text">Reconnecting to Lar…</span>
        {connection.pendingMutations > 0 ? (
          <span className="font-sans text-sm/xs text-text-muted">
            {plural(connection.pendingMutations, "change")} waiting to sync.
          </span>
        ) : null}
      </div>
    );
  }

  return player.mediaOnline ? null : (
    <div role="alert" className={BANNER}>
      <span aria-hidden className="size-2 shrink-0 rounded-full bg-danger" />
      <span className="font-sans text-sm/xs font-medium text-text">
        Can't reach the media service.
      </span>
      <span className="font-sans text-sm/xs text-text-muted">
        You can browse and edit playlists. Playing and scanning are paused.
      </span>
    </div>
  );
}
