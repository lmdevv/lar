import { Link } from "@tanstack/react-router";

import { cn } from "@/lib/utils";

const PAGES = [
  { to: "/settings/account", label: "Account" },
  { to: "/settings/playback", label: "Playback" },
] as const;

const itemClassName =
  "flex h-11 shrink-0 items-center justify-between rounded-sm px-2.5 font-sans text-md/base text-text-muted outline-none hover:text-text focus-visible:ring-2 focus-visible:ring-ring/50 lg:h-9 lg:text-base/sm";

/**
 * The settings navigation: the music client's own pages. API keys and the server's people,
 * libraries, and jobs live in the account client's settings.
 */
export function SettingsNav({ className }: { readonly className?: string }) {
  return (
    <nav aria-label="Settings" className={cn("flex flex-col gap-0.5", className)}>
      {PAGES.map((page) => (
        <Link
          key={page.label}
          to={page.to}
          className={itemClassName}
          activeProps={{ className: "bg-surface font-semibold text-text", "aria-current": "page" }}
        >
          {page.label}
        </Link>
      ))}
    </nav>
  );
}
