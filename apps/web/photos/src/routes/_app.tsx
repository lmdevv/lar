import { Outlet, createFileRoute } from "@tanstack/react-router";

import { RequireSession } from "@/session/session";
import { AppShell } from "@/shell/app-shell";

/** Every signed-in screen: the session gate, and the top bar around the screen. */
export const Route = createFileRoute("/_app")({
  component: () => (
    <RequireSession>
      <AppShell>
        <Outlet />
      </AppShell>
    </RequireSession>
  ),
});
