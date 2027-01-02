import { TvAmbientBackdrop } from "@lar-media/tv-ui/backdrop";
import { TvScreen } from "@lar-media/tv-ui/layout";
import { TvTopNav } from "@lar-media/tv-ui/nav";
import { router, Slot, usePathname } from "expo-router";
import { useState } from "react";

import { HomeAmbientProvider, NavNowPlaying } from "@/components/tabs-ambient";
import { useTvPlayer } from "@/player/tv-player";
import { useTvSession } from "@/session/tv-session";

const TABS = [
  { id: "home", label: "Home" },
  { id: "library", label: "Library" },
  { id: "search", label: "Search" },
] as const;

type TabId = (typeof TABS)[number]["id"];

const ROUTES = { home: "/", library: "/library", search: "/search" } as const satisfies Record<
  TabId,
  string
>;

const activeTabOf = (pathname: string): TabId =>
  TABS.find((tab) => tab.id !== "home" && pathname.startsWith(ROUTES[tab.id]))?.id ?? "home";

/** The main screens of Lar Music TV under one nav and shared ambient ground. */
export default function TabsLayout() {
  const pathname = usePathname();
  const { settled } = useTvSession();
  const { nowPlaying, status } = useTvPlayer();
  const [homeAmbient, setHomeAmbient] = useState<string | undefined>(undefined);

  if (settled === null || settled.kind !== "ready") return null;

  const activeId = activeTabOf(pathname);
  const playingArt = nowPlaying?.artUrl ?? undefined;
  const ambientUrl = activeId === "home" ? (homeAmbient ?? playingArt) : playingArt;
  const ambientDim = activeId === "home" ? 0.62 : 0.9;

  return (
    <TvScreen>
      <TvAmbientBackdrop imageUrl={ambientUrl} dim={ambientDim} />
      <TvTopNav
        tabs={TABS}
        activeId={activeId}
        username={settled.user.username}
        onSelect={(id) => router.replace(ROUTES[id])}
        onOpenSettings={() => router.push("/settings")}
        trailing={
          nowPlaying === null ? undefined : (
            <NavNowPlaying
              title={nowPlaying.title}
              artist={nowPlaying.artist}
              artUrl={nowPlaying.artUrl}
              playing={status === "playing"}
              onPress={() => router.push("/now-playing")}
            />
          )
        }
      />
      <HomeAmbientProvider onChange={setHomeAmbient}>
        <Slot />
      </HomeAmbientProvider>
    </TvScreen>
  );
}
