import { TvScreen } from "@lar-media/tv-ui/layout";
import { TvTopNav } from "@lar-media/tv-ui/nav";
import { router, Slot, usePathname } from "expo-router";

import { useTvSession } from "@/session/tv-session";

const TABS = [
  { id: "home", label: "Home" },
  { id: "my-list", label: "My List" },
  { id: "search", label: "Search" },
] as const;

type TabId = (typeof TABS)[number]["id"];

const ROUTES = { home: "/", "my-list": "/my-list", search: "/search" } as const satisfies Record<
  TabId,
  string
>;

const activeTabOf = (pathname: string): TabId =>
  TABS.find((tab) => tab.id !== "home" && pathname.startsWith(ROUTES[tab.id]))?.id ?? "home";

/** The main screens of Lar Movies TV under one nav. */
export default function TabsLayout() {
  const pathname = usePathname();
  const { settled } = useTvSession();

  if (settled === null || settled.kind !== "ready") return null;

  return (
    <TvScreen>
      <TvTopNav
        tabs={TABS}
        activeId={activeTabOf(pathname)}
        username={settled.user.username}
        onSelect={(id) => router.replace(ROUTES[id])}
        onOpenSettings={() => router.push("/settings")}
      />
      <Slot />
    </TvScreen>
  );
}
