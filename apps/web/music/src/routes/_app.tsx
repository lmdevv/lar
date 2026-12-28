import { useState } from "react";
import { RadioProvider } from "@lar-media/player/radio";
import { browserRadio } from "@lar-media/player/browser-radio";
import { MusicPlayer } from "@/components/player/radio";
import { preloadGuestPolicy } from "@lar-media/sdk/react/guest-links";
import { Outlet, createFileRoute } from "@tanstack/react-router";

import { GuestLinksProvider } from "@/components/guests/guest-links";
import { CastProvider } from "@/casting/cast-provider";
import { HouseholdListPlayer } from "@/components/library/list-player";
import { MixPlayerProvider } from "@/components/library/mix-player";
import { AppShell } from "@/components/shell/app-shell";
import { MEDIA_BASE_URL } from "@/env";
import { useMe } from "@/lib/platform";
import { BlankPage } from "@/session/session";

export const Route = createFileRoute("/_app")({
  // Started with every page, so its menus know whether to offer guest links; not waited for.
  loader: ({ context: { platform } }) => {
    void preloadGuestPolicy(platform);
  },
  component: AppLayout,
});

/**
 * The signed-in shell: the player for this browser, which plays every screen's lists, and its
 * Chromecast, around every screen. The session gate waited for the person already; a new person
 * gets a player of their own.
 */
function AppLayout() {
  const me = useMe();
  const [radio] = useState(browserRadio);

  if (me === undefined) return <BlankPage />;

  return (
    <RadioProvider key={me.userId} base={MEDIA_BASE_URL} device={radio}>
      <MusicPlayer person={me.userId}>
        <CastProvider>
          <GuestLinksProvider>
            <HouseholdListPlayer>
              <MixPlayerProvider>
                <AppShell>
                  <Outlet />
                </AppShell>
              </MixPlayerProvider>
            </HouseholdListPlayer>
          </GuestLinksProvider>
        </CastProvider>
      </MusicPlayer>
    </RadioProvider>
  );
}
