import { RotateCwIcon } from "lucide-react";

import { reloadOffer, THIS_RELEASE, useServerRelease } from "@lar-media/ui/lib/server-release";
import { cn } from "@lar-media/ui/lib/utils";

/**
 * This page's release and the server's, in mono, such as `App 0.11.1 · Server 0.12.0`, with a
 * Reload button while they differ. Each settings nav ends with it; `className` sets its type size.
 */
export function ReleaseLine({ className }: { readonly className?: string }) {
  const server = useServerRelease();

  return (
    <p
      className={cn(
        "flex items-center gap-1.5 font-mono whitespace-nowrap text-text-muted",
        className,
      )}
    >
      {server === undefined ? `App ${THIS_RELEASE}` : `App ${THIS_RELEASE} · Server ${server}`}
      {reloadOffer(server) === null ? null : (
        <button
          type="button"
          aria-label="Reload"
          title="Reload"
          onClick={() => {
            window.location.reload();
          }}
          className="flex size-6 cursor-pointer items-center justify-center rounded-full transition-colors hover:text-text"
        >
          <RotateCwIcon className="size-3.5" strokeWidth={1.75} aria-hidden />
        </button>
      )}
    </p>
  );
}
