import { Outlet, createFileRoute } from "@tanstack/react-router";

import { PhotoListsProvider } from "@/library/lists";
import { ServerPictures } from "@/library/server-pictures";
import { RequireSession } from "@/session/session";
import { SharedDeviceScreen } from "@/shell/states";

/**
 * Every signed-in screen: the session gate, and the session's own photos and what opens them. A
 * person's tile on a shared device may see none, and asks for none.
 */
export const Route = createFileRoute("/_app")({
  component: () => (
    <RequireSession>
      {({ sessionId, scopes }) =>
        scopes.includes("photos:read") ? (
          <PhotoListsProvider key={sessionId}>
            <ServerPictures>
              <Outlet />
            </ServerPictures>
          </PhotoListsProvider>
        ) : (
          <SharedDeviceScreen />
        )
      }
    </RequireSession>
  ),
});
