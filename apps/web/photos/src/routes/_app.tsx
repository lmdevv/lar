import { Outlet, createFileRoute } from "@tanstack/react-router";

import { PhotoListsProvider } from "@/library/lists";
import { ServerPictures } from "@/library/server-pictures";
import { RequireSession } from "@/session/session";
import { SharedDeviceScreen } from "@/shell/states";
import { UploadsProvider } from "@/upload/uploads-provider";
import { QuestionsProvider } from "@/view/ask";

/**
 * Every signed-in screen: the session gate, and the session's own photos and what opens them. The
 * uploads and the questions that come late are outside the gate, which has no screens while the
 * server cannot say whose session it is. A person's tile on a shared device may see no photos, and asks for none.
 */
export const Route = createFileRoute("/_app")({
  component: () => (
    <UploadsProvider>
      <QuestionsProvider>
        <RequireSession>
          {(session) =>
            session.scopes.includes("photos:read") ? (
              <PhotoListsProvider key={session.sessionId}>
                <ServerPictures>
                  <Outlet />
                </ServerPictures>
              </PhotoListsProvider>
            ) : (
              <SharedDeviceScreen />
            )
          }
        </RequireSession>
      </QuestionsProvider>
    </UploadsProvider>
  ),
});
