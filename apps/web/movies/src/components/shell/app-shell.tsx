import { Avatar } from "@lar-media/ui/components/avatar";
import { CommandMenu } from "@lar-media/ui/components/command-menu";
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

  const scrolled = useScrolledPast(SCROLL_THRESHOLD_PX);
  const current = sectionOf(pathname);
  const root = useCommandRoot({ navigate, query, scopes, player: null });

  const openMenu = useCallback((start?: string) => {
    setMenu(start === undefined ? { open: true } : { open: true, start });
  }, []);

  const name = me === null ? "" : nameOf(me);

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
          "fixed inset-x-0 top-0 z-40 px-4 transition-colors duration-200 md:px-page-gutter",
          overMedia ? "bg-linear-to-b from-dark-bg/55 to-transparent" : "bg-page",
        )}
      >
        <TopBar
          overMedia={overMedia}
          className="mx-auto max-w-content"
          brand={
            <Link to="/" aria-label="Lar Movies home" className="shrink-0 rounded-bar">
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
              <button
                type="button"
                aria-label={`${name}: switch person`}
                onClick={() => openMenu(SWITCH_PERSON_COMMAND)}
                className="cursor-pointer rounded-poster"
              >
                <Avatar name={name} size="sm" decorative />
              </button>
            </>
          }
        />
      </div>

      <main className={cn("pb-20", !hero && "pt-17")}>
        <InShell>{children}</InShell>
      </main>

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
