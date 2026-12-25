import type { MigrationSourceFailure } from "@lar-media/contracts/models/migration";
import { SOURCE_NAMES } from "@lar-media/contracts/migration-plan";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import { CalmState } from "@lar-media/ui/components/calm-state";
import { describeFailure } from "@lar-media/ui/lib/failure";
import { useNavigate } from "@tanstack/react-router";
import { Match } from "effect";
import { useEffect, useState } from "react";

import { parseImportRunId } from "@/components/admin/route-params";
import type { ImportRunId } from "@/components/admin/route-params";
import type { ImportRun } from "@/components/admin/types";
import { Block } from "@/components/browse/skeletons";

import { Connect } from "./connect";
import type { Preview } from "./connect";
import { Done, Importing } from "./import-progress";
import { EMPTY_FORM, isRunning } from "./migration-model";
import type { SourceForm } from "./migration-model";
import { Review } from "./review";

/** The newest imports the page looks through for one still running. */
const RECENT_RUNS = { paginationOpts: { numItems: 10, cursor: null } };

/**
 * Preloads what the import page opens with, for its route's loader: the newest imports, and the
 * import the address pins when it names one.
 */
export const preloadMigration = async (
  platform: PlatformSdk,
  importId: ImportRunId | undefined,
): Promise<void> => {
  await Promise.all([
    platform.movies.imports.list.preload(RECENT_RUNS),
    importId === undefined ? undefined : platform.movies.imports.get.preload({ importId }),
  ]);
};

/** The import page while it finds out whether an import is running. */
export function MigrationLoading() {
  return (
    <div role="status" aria-label="Loading" aria-busy className="flex max-w-120 flex-col gap-6">
      <div aria-hidden className="flex flex-col gap-2">
        <Block tone="bar" className="h-9 w-48 rounded-control" />
        <Block tone="bar" className="h-4 w-72 max-w-full rounded-bar" />
      </div>
      <div aria-hidden className="flex flex-col gap-4">
        <div className="flex gap-3">
          <Block tone="bar" className="h-10 w-28 rounded-control" />
          <Block tone="bar" className="h-10 w-24 rounded-control" />
        </div>
        {[0, 1].map((field) => (
          <div key={field} className="flex flex-col gap-1.5">
            <Block tone="bar" className="h-4 w-24 rounded-bar" />
            <Block tone="bar" className="h-11 w-full rounded-control" />
          </div>
        ))}
        <Block tone="bar" className="h-10 w-32 rounded-control" />
      </div>
    </div>
  );
}

type Step =
  | { readonly kind: "connect"; readonly failure: MigrationSourceFailure | null }
  | { readonly kind: "review"; readonly preview: Extract<Preview, { readonly status: "ready" }> };

/**
 * Import from Jellyfin or Plex: connect, review one summary, import, done. Media files never
 * move; the server adds the same folders in place. A running import shows whenever the page opens
 * and is pinned to the URL, so the page lands on Done when it ends.
 *
 * @param importId - The import this page started or last showed, from the URL.
 */
export function MigrationScreen({ importId }: { readonly importId: ImportRunId | undefined }) {
  const platform = usePlatform();

  const runs = usePlatformQuery(platform.movies.imports.list, RECENT_RUNS);

  const pinned = usePlatformQuery(
    platform.movies.imports.get,
    ...(importId === undefined ? (["skip"] as const) : ([{ importId }] as const)),
  );

  const [form, setForm] = useState<SourceForm>(EMPTY_FORM);
  const [step, setStep] = useState<Step>({ kind: "connect", failure: null });
  const navigate = useNavigate();
  const active = runs.status === "success" ? runs.data.page.find(isRunning) : undefined;
  const activeId = active?.importId;

  useEffect(() => {
    if (activeId !== undefined && activeId !== importId) {
      void navigate({ to: "/admin/migration", search: { run: activeId }, replace: true });
    }
  }, [activeId, importId, navigate]);

  if (runs.status === "loading" || (importId !== undefined && pinned.status === "loading")) {
    return <MigrationLoading />;
  }

  if (runs.status === "error") {
    return (
      <CalmState
        className="py-24"
        title="Couldn’t load imports"
        description={describeFailure(runs.error)}
        actions={
          <Button variant="raised" size="sm" onClick={runs.retry}>
            Try again
          </Button>
        }
      />
    );
  }

  const shown: ImportRun | undefined =
    active ?? (pinned.status === "success" ? pinned.data : undefined);

  if (shown !== undefined) {
    return Match.value(shown.job.status).pipe(
      Match.when("succeeded", () => <Done run={shown} />),
      Match.whenOr("failed", "canceled", () => (
        <CalmState
          className="py-24"
          title={`The import from ${SOURCE_NAMES[shown.source]} stopped`}
          description={shown.job.error ?? "It was cancelled before it finished."}
          actions={
            <Button onClick={() => void navigate({ to: "/admin/migration", search: {} })}>
              Start again
            </Button>
          }
        />
      )),
      Match.orElse(() => <Importing run={shown} />),
    );
  }

  if (step.kind === "connect") {
    return (
      <Connect
        form={form}
        failure={step.failure}
        onFormChange={setForm}
        onReady={(preview) => setStep({ kind: "review", preview })}
        onFailed={(next) => setStep({ kind: "connect", failure: next })}
      />
    );
  }

  return (
    <Review
      form={form}
      preview={step.preview}
      onPreview={(next) => setStep({ kind: "review", preview: next })}
      onFailed={(next) => setStep({ kind: "connect", failure: next })}
      onBack={() => setStep({ kind: "connect", failure: null })}
      onStarted={(started) =>
        void navigate({
          to: "/admin/migration",
          search: { run: parseImportRunId(started.importId) },
        })
      }
    />
  );
}
