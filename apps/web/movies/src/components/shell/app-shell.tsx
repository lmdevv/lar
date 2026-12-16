import { Avatar } from "@lar-media/ui/components/avatar";
import { CommandMenu } from "@lar-media/ui/components/command-menu";
import { CompactTopBar, LargeTitle } from "@lar-media/ui/components/phone-title";
import { TabBar, TabBarItem, TabBarSearch } from "@lar-media/ui/components/tab-bar";
import { SearchTrigger, TopBar, TopBarLink } from "@lar-media/ui/components/top-bar";
import { unlessYielding } from "@lar-media/ui/lib/focus-policy";
import { moveRowFocus } from "@lar-media/ui/lib/row-focus";
import { cn } from "@lar-media/ui/lib/utils";
import { Link, useLocation, useMatches, useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";

import { SWITCH_PERSON_COMMAND, useCommandRoot } from "@/commands";
import { HOTKEYS } from "@/lib/hotkeys";
import { useShortcuts } from "@/lib/use-shortcuts";
import { nameOf, useMe, useScopes } from "@/session/session";

import { MoviesMark } from "./movies-mark";
import { InShell } from "./route-states";
import { ScanToast } from "./scan-toast";
import { SECTIONS, sectionOf } from "./sections";

const SCROLL_THRESHOLD_PX = 48;

type MenuState = { readonly open: false } | { readonly open: true; readonly start?: string };

function useScrolledPast(threshold: number): boolean {
  const [scrolled, setScrolled] = useState(false);

  useEffect(() => {
    const update = (): void => setScrolled(window.scrollY > threshold);

    update();
    window.addEventListener("scroll", update, { passive: true });

    return () => window.removeEventListener("scroll", update);
  }, [threshold]);

  return scrolled;
}

/**
 * The signed-in app frame. At `md` and up: the Netflix-style top bar, transparent over a route's
 * hero and solid once scrolled. Below `md`: a large title that hands over to a compact glass bar,
 * and the floating glass tab bar with its search circle. It hosts the command menu, the global
 * keyboard shortcuts, the account button that opens it at switching person, and the scanning
 * toast.
 *
 * A route opts into the transparent bar over its billboard with `staticData: { hero: true }`, and
 * out of the phone large title with `staticData: { phoneTitle: false }`.
 */
export function AppShell({ children }: { readonly children: ReactNode }) {
  const me = useMe();
  const scopes = useScopes();
  const [menu, setMenu] = useState<MenuState>({ open: false });
  const [query, setQuery] = useState("");
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });

  const hero = useMatches({
    select: (matches) => matches.some((match) => match.staticData.hero === true),
  });

  const phoneTitle = useMatches({
    select: (matches) => !matches.some((match) => match.staticData.phoneTitle === false),
  });

  const scrolled = useScrolledPast(SCROLL_THRESHOLD_PX);
  const current = sectionOf(pathname);

  const title =
    pathname === "/"
      ? me === null
        ? ""
        : `For ${nameOf(me)}`
      : (current?.label ?? (pathname.startsWith("/settings") ? "Settings" : ""));

  const root = useCommandRoot({ navigate, query, scopes, player: null });

  const openMenu = useCallback((start?: string) => {
    setMenu(start === undefined ? { open: true } : { open: true, start });
  }, []);

  const name = me === null ? "" : nameOf(me);

  const accountButton = (size: "xs" | "sm", round: boolean) => (
    <button
      type="button"
      aria-label={`${name}: switch person`}
      onClick={() => openMenu(SWITCH_PERSON_COMMAND)}
      className={cn("cursor-pointer", round ? "rounded-pill" : "rounded-poster")}
    >
      <Avatar name={name} size={size} round={round} decorative />
    </button>
  );

  useShortcuts([
    {
      hotkey: HOTKEYS["command-menu.toggle"],
      callback: (event) => {
        event.preventDefault();
        setMenu((state) => (state.open ? { open: false } : { open: true }));
      },
    },
    { hotkey: HOTKEYS["search.open"], callback: unlessYielding(() => openMenu()) },
    { hotkey: HOTKEYS["go.home"], callback: unlessYielding(() => void navigate({ to: "/" })) },
    {
      hotkey: HOTKEYS["go.movies"],
      callback: unlessYielding(() => void navigate({ to: "/movies" })),
    },
    {
      hotkey: HOTKEYS["go.shows"],
      callback: unlessYielding(() => void navigate({ to: "/shows" })),
    },
    {
      hotkey: HOTKEYS["go.my-list"],
      callback: unlessYielding(() => void navigate({ to: "/my-list" })),
    },
    {
      hotkey: HOTKEYS["go.settings"],
      callback: unlessYielding(() => void navigate({ to: "/settings" })),
    },
    { hotkey: HOTKEYS["rows.next"], callback: unlessYielding(() => moveRowFocus(1)) },
    { hotkey: HOTKEYS["rows.previous"], callback: unlessYielding(() => moveRowFocus(-1)) },
  ]);

  const overMedia = hero && !scrolled;

  return (
    <div className="min-h-svh bg-page text-text">
      <div
        className={cn(
          "fixed inset-x-0 top-0 z-40 hidden px-page-gutter transition-colors duration-200 md:block",
          overMedia ? "bg-linear-to-b from-dark-bg/55 to-transparent" : "bg-page",
        )}
      >
        <TopBar
          overMedia={overMedia}
          className="mx-auto max-w-content"
          brand={
            <Link to="/" aria-label="Lar Movies home" className="rounded-bar">
              <MoviesMark />
            </Link>
          }
          nav={SECTIONS.map((section) => (
            <TopBarLink
              key={section.to}
              active={current?.to === section.to}
              render={<Link to={section.to} />}
            >
              {section.label}
            </TopBarLink>
          ))}
          actions={
            <>
              <SearchTrigger
                hotkey={HOTKEYS["command-menu.toggle"].defaultHotkey}
                onClick={() => openMenu()}
              />
              {accountButton("sm", false)}
            </>
          }
        />
      </div>

      {phoneTitle ? (
        <CompactTopBar
          title={title}
          visible={scrolled}
          className="fixed inset-x-0 top-0 z-40 md:hidden"
          trailing={accountButton("xs", true)}
        />
      ) : null}

      <main className={cn("pb-32 md:pb-20", !hero && "md:pt-17")}>
        {title === "" || !phoneTitle ? null : (
          <LargeTitle
            title={title}
            className="pt-[max(env(safe-area-inset-top),var(--spacing-4))] md:hidden"
            trailing={accountButton("sm", true)}
          />
        )}
        <InShell>{children}</InShell>
      </main>

      <TabBar
        minimized={scrolled}
        className="fixed inset-x-4 bottom-[max(env(safe-area-inset-bottom),var(--spacing-6))] z-40 md:hidden"
        search={
          <TabBarSearch
            onClick={() => void navigate({ to: "/search" })}
            className={cn(pathname === "/search" && "text-accent")}
          />
        }
      >
        {SECTIONS.map((section) => (
          <TabBarItem
            key={section.to}
            label={section.label}
            icon={<section.icon strokeWidth={1.75} aria-hidden />}
            active={current?.to === section.to}
            render={<Link to={section.to} />}
          />
        ))}
      </TabBar>

      {scopes.has("movies:edit") ? <ScanToast /> : null}

      <CommandMenu
        open={menu.open}
        start={menu.open ? menu.start : undefined}
        onOpenChange={(open) => {
          setMenu(open ? { open: true } : { open: false });

          if (!open) setQuery("");
        }}
        onQueryChange={(text, page) => {
          if (page.id === "root") setQuery(text);
        }}
        root={root}
      />
    </div>
  );
}
