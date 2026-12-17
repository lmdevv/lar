import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { cn } from "@lar-media/ui/lib/utils";
import type { Hotkey } from "@tanstack/hotkeys";
import { SearchIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { Keys, ariaKeyShortcuts } from "./keys";

/**
 * The top bar: the app's mark and section links on the left; search, the room pill and the avatar
 * on the right.
 *
 * @param overMedia - The bar floats transparent over a hero backdrop with white chrome. Otherwise it
 *   sits on the page color and follows the theme.
 * @param brand - The app's mark, for example inside a link to Home.
 */
export function TopBar({
  nav,
  actions,
  brand,
  overMedia = false,
  className,
}: {
  readonly nav?: ReactNode;
  readonly actions?: ReactNode;
  readonly brand: ReactNode;
  readonly overMedia?: boolean;
  readonly className?: string;
}) {
  return (
    <header
      data-slot="top-bar"
      className={cn(
        "flex h-17 w-full items-center justify-between gap-4 font-sans md:gap-6",
        overMedia ? "on-media" : "text-text",
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-5 md:gap-9">
        {brand}
        {nav === undefined ? null : (
          <nav
            aria-label="Sections"
            className="flex min-w-0 items-center gap-3.5 overflow-x-auto scrollbar-none md:gap-5.5"
          >
            {nav}
          </nav>
        )}
      </div>
      {actions === undefined ? null : (
        <div className="flex shrink-0 items-center gap-3 md:gap-4.5">{actions}</div>
      )}
    </header>
  );
}

/**
 * A section link in the {@link TopBar}. Pass the router's link through `render`; `active` marks the
 * current section (bold, full contrast, `aria-current="page"`).
 */
export function TopBarLink({
  active = false,
  className,
  render,
  ...props
}: useRender.ComponentProps<"a"> & { readonly active?: boolean }) {
  return useRender({
    defaultTagName: "a",
    render,
    props: mergeProps<"a">(
      {
        "aria-current": active ? "page" : undefined,
        className: cn(
          "rounded-bar text-small/4.5 whitespace-nowrap transition-colors",
          active ? "font-semibold text-text" : "font-medium text-text-muted hover:text-text",
          className,
        ),
      },
      props,
    ),
  });
}

/**
 * The single "Search ⌘K" field. It is a button that opens the command menu, not a text input.
 *
 * @param hotkey - The shortcut that opens the menu, drawn as this platform's keycaps.
 */
export function SearchTrigger({
  hotkey,
  className,
  type = "button",
  ...props
}: ComponentProps<"button"> & { readonly hotkey: Hotkey }) {
  return (
    <button
      data-slot="search-trigger"
      type={type}
      aria-label="Search"
      aria-haspopup="dialog"
      aria-keyshortcuts={ariaKeyShortcuts(hotkey)}
      className={cn(
        "flex h-8.5 w-8.5 shrink-0 cursor-pointer items-center justify-center gap-2 rounded-control bg-text/10 text-left text-text-muted transition-colors hover:bg-text/15 sm:w-44 sm:justify-start sm:pr-2.5 sm:pl-3 md:w-55",
        className,
      )}
      {...props}
    >
      <SearchIcon className="size-4 shrink-0" strokeWidth={1.75} aria-hidden />
      <span className="hidden flex-1 font-sans text-label/label sm:inline">Search</span>
      <Keys aria-hidden hotkey={hotkey} className="hidden sm:inline-flex" />
    </button>
  );
}

/**
 * The "Room · N" pill, shown only while a watch room is active; `count` is how many are in the
 * room. It renders a button; pass the router's link through `render` when it navigates.
 */
export function RoomPill({
  count,
  className,
  render,
  ...props
}: useRender.ComponentProps<"button"> & {
  readonly count: number;
}) {
  return useRender({
    defaultTagName: "button",
    render,
    props: mergeProps<"button">(
      {
        type: render === undefined ? "button" : undefined,
        className: cn(
          "flex h-7 shrink-0 cursor-pointer items-center gap-2 rounded-pill border border-accent px-2.5 font-sans transition-colors hover:bg-accent/15",
          className,
        ),
        children: (
          <>
            <span aria-hidden className="size-1.75 shrink-0 rounded-pill bg-accent" />
            <span className="text-caption/4 font-semibold whitespace-nowrap text-text">
              Room · {count}
            </span>
          </>
        ),
      },
      props,
    ),
  });
}
