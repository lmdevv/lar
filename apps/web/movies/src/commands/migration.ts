import { SOURCE_NAMES } from "@lar-media/contracts/migration-plan";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import type { CommandItem } from "@lar-media/ui/lib/command-menu";
import { toastFailure } from "@lar-media/ui/lib/failure";
import { CircleXIcon, DownloadIcon, LoaderIcon } from "lucide-react";
import { useMemo } from "react";

import { formatPercent } from "@/components/admin/format";
import { PHASE_LABELS, importFraction } from "@/components/migration/migration-model";
import { reportMovedOn } from "@/lib/canceled";
import { orSkip } from "@/lib/query-state";
import { isActive } from "@/lib/scan-progress";

import type { CommandContext, CommandContribution } from "./contribution";

/** Imports listed for progress: the newest, where a running one is. */
const RECENT_IMPORTS = 10;

/**
 * Importing for `admin` sessions: open the import from Jellyfin or Plex, and while an import runs,
 * its progress and a way to cancel it.
 */
export const useMigrationCommands = (context: CommandContext): CommandContribution => {
  const platform = usePlatform();
  const { navigate, scopes } = context;
  const admin = scopes.has("admin");
  const cancel = platform.movies.imports.cancel;

  const runs = usePlatformQuery(
    platform.movies.imports.list,
    ...orSkip(admin ? { paginationOpts: { numItems: RECENT_IMPORTS, cursor: null } } : null),
  );

  return useMemo((): CommandContribution => {
    if (!admin) return { groups: [] };

    const running =
      runs.status === "success" ? runs.data.page.filter((run) => isActive(run.job)) : [];

    const open: CommandItem = {
      kind: "action",
      id: "go:/admin/migration",
      title: "Import from Jellyfin or Plex",
      keywords: ["migration", "migrate", "jellyfin", "plex", "import", "admin"],
      leading: { kind: "icon", icon: DownloadIcon },
      perform: () => navigate({ to: "/admin/migration" }),
    };

    const progress = running.map((run): CommandItem => {
      const fraction = importFraction(run);

      return {
        kind: "action",
        id: `migration-job:${run.job.jobId}`,
        title: `Importing from ${SOURCE_NAMES[run.source]}`,
        detail: `${formatPercent(fraction)} · ${PHASE_LABELS[run.phase]}`,
        keywords: ["migration", "import", "job"],
        leading: { kind: "icon", icon: LoaderIcon },
        progress: fraction,
        perform: () => navigate({ to: "/admin/migration", search: { run: run.importId } }),
      };
    });

    const cancelable = running.filter((run) => !run.job.canceling);

    const stop: ReadonlyArray<CommandItem> =
      cancelable.length === 0
        ? []
        : [
            {
              kind: "action",
              id: "migration:cancel",
              title: "Cancel import",
              keywords: ["stop", "migration", "jellyfin", "plex"],
              leading: { kind: "icon", icon: CircleXIcon },
              perform: async () => {
                try {
                  const answers = await Promise.all(
                    cancelable.map((run) =>
                      cancel({ importId: run.importId, attempt: run.job.attempt }),
                    ),
                  );

                  reportMovedOn(answers, "import");
                } catch (cause) {
                  toastFailure(cause);
                }
              },
            },
          ];

    return {
      groups: [
        { id: "go", label: "Go to", items: [open] },
        { id: "actions", label: "Actions", items: [...progress, ...stop] },
      ],
    };
  }, [admin, runs, navigate, cancel]);
};
