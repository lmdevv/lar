import { ReleaseLine } from "@lar-media/ui/components/release-line";
import { Link } from "@tanstack/react-router";

import { cn } from "@/lib/utils";

const PAGES = [
  { to: "/settings/account", label: "Account" },
  { to: "/settings/playback", label: "Playback" },
] as const;

const itemClassName =
  "flex h-9 shrink-0 items-center justify-between rounded-sm px-2.5 font-sans text-base/sm text-text-muted outline-none hover:text-text focus-visible:ring-2 focus-visible:ring-ring/50";

export function SettingsNav({ className }: { readonly className?: string }) {
  return (
    <nav
      aria-label="Settings"
      className={cn(
        "flex flex-row items-center gap-1 md:flex-col md:items-stretch md:gap-0.5",
        className,
      )}
    >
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
      <ReleaseLine className="ml-auto h-9 px-2.5 text-xs md:mt-4 md:ml-0" />
    </nav>
  );
}
