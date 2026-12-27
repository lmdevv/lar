import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { Avatar } from "@lar-media/ui/components/avatar";
import { TopBar } from "@lar-media/ui/components/top-bar";
import { cn } from "@lar-media/ui/lib/utils";
import { Link } from "@tanstack/react-router";
import { ArchiveIcon, HeartIcon, ImagesIcon, Trash2Icon } from "lucide-react";
import type { ReactNode } from "react";

import { UploadButton } from "@/upload/upload-button";

import mark from "../../../../../brand/lar-photos.svg";

import { ConnectionSign } from "./connection";
import { useOnTimeline } from "./on-timeline";

/** The top bar's height in pixels. It stays over the page, so screens start and scroll below it. */
export const TOP_BAR_HEIGHT = 56;

/** The way back to the account client at the root, as the signed-in person. */
function AccountLink() {
  const platform = usePlatform();
  const me = usePlatformQuery(platform.core.auth.sessions.current);

  if (me.status !== "success") return null;

  const name = me.data.displayName ?? me.data.username;

  return (
    <a href="/" aria-label={`${name}: Lar home`} title="Lar home" className="ml-1 rounded-pill">
      <Avatar name={name} round centered decorative className="bg-surface" />
    </a>
  );
}

const FAVORITES = { to: "/favorites", name: "Favorites", icon: HeartIcon } as const;

const ALBUMS = { to: "/albums", name: "Albums", icon: ImagesIcon } as const;

const SECTIONS = [
  ALBUMS,
  FAVORITES,
  { to: "/archive", name: "Archive", icon: ArchiveIcon },
  { to: "/trash", name: "Trash", icon: Trash2Icon },
] as const;

/**
 * The screens beside the timeline, as icons. Only a person with a vault has an archive and a trash:
 * the photos of a library stay as its folder has them.
 */
function Sections() {
  const { photos } = usePlatform();
  const vault = usePlatformQuery(photos.vault.get);
  const hasVault = vault.status === "success" && vault.data !== null;

  return (
    <nav aria-label="Sections" className="flex items-center">
      {(hasVault ? SECTIONS : [ALBUMS, FAVORITES]).map(({ to, name, icon: Icon }) => (
        <Link
          key={to}
          to={to}
          aria-label={name}
          title={name}
          className="flex h-10 w-10 items-center justify-center max-[24rem]:w-9 rounded-pill transition-colors hover:bg-text/10"
          activeProps={{ className: "text-text" }}
          inactiveProps={{ className: "text-text-muted" }}
        >
          {({ isActive }) => (
            <Icon
              className={cn("size-5", isActive && "fill-current/20")}
              strokeWidth={isActive ? 2.25 : 1.75}
              aria-hidden
            />
          )}
        </Link>
      ))}
    </nav>
  );
}

/**
 * The top bar around every screen: the app's mark, which goes to the timeline, the other screens,
 * and the way back to the person's Lar.
 *
 * @param title - The screen's name, beside the mark; the timeline has none.
 * @param covered - Whether another bar is over the top bar, which then can't be reached.
 */
export function AppShell({
  title,
  covered = false,
  children,
}: {
  readonly title?: string | undefined;
  readonly covered?: boolean;
  readonly children: ReactNode;
}) {
  const isTimeline = useOnTimeline();

  return (
    <div className="flex min-h-svh flex-col bg-page text-text">
      <div
        inert={covered}
        className="sticky top-0 z-30 bg-page px-3"
        style={{ height: TOP_BAR_HEIGHT }}
      >
        <TopBar
          className="h-full"
          brand={
            <div className="flex min-w-0 items-center gap-3">
              <Link to="/" aria-label="Lar Photos" className="shrink-0 rounded-bar">
                <img src={mark} alt="" className="size-8" />
              </Link>
              {title === undefined ? null : (
                // The narrowest phones have no room for it beside the icons, which show where one is too.
                <h1 className="truncate text-lead/body font-semibold max-[24rem]:sr-only">
                  {title}
                </h1>
              )}
            </div>
          }
          actions={
            <div className="flex items-center gap-1">
              <ConnectionSign />
              {/* A small phone's bar has no room for it beside a screen's name, and an album takes none. */}
              <UploadButton
                kind="icon"
                className={cn("text-text-muted", !isTimeline && "max-sm:hidden")}
              />
              <Sections />
              <AccountLink />
            </div>
          }
        />
      </div>
      {children}
    </div>
  );
}
