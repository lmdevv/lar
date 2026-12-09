import { PlayerProvider } from "@lar-media/player/react";
import { preloadGuestPolicy } from "@lar-media/ui/lib/use-guest-links";
import { Outlet, createFileRoute } from "@tanstack/react-router";

import { GuestLinksProvider } from "@/components/guests/guest-links";
import { CastProvider } from "@/casting/cast-provider";
import { HouseholdListPlayer } from "@/components/library/list-player";
import { AppShell } from "@/components/shell/app-shell";
import { MEDIA_BASE_URL } from "@/env";

export const Route = createFileRoute("/_app")({
  // Started with every page, so its menus know whether to offer guest links; not waited for.
  loader: ({ context: { platform } }) => {
    void preloadGuestPolicy(platform);
  },
  component: AppLayout,
});

/**
 * The signed-in shell: the player for this browser, which plays every screen's lists, and its
 * Chromecast, around every screen.
 */
function AppLayout() {
  return (
    <PlayerProvider mediaBaseUrl={MEDIA_BASE_URL}>
      <CastProvider>
        <GuestLinksProvider>
          <HouseholdListPlayer>
            <AppShell>
              <Outlet />
            </AppShell>
          </HouseholdListPlayer>
        </GuestLinksProvider>
      </CastProvider>
    </PlayerProvider>
  );
}
