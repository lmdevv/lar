import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import { PageHeader } from "@lar-media/ui/components/page-header";
import { ProgressBar } from "@lar-media/ui/components/progress-bar";
import { Spinner } from "@lar-media/ui/components/spinner";
import { buttonVariants } from "@lar-media/ui/lib/button-variants";
import { usePages } from "@lar-media/ui/lib/pages";
import { cn } from "@lar-media/ui/lib/utils";
import { Link } from "@tanstack/react-router";
import { ChevronRightIcon, RotateCwIcon } from "lucide-react";

import { useNow } from "@lar-media/ui/lib/use-now";
import { Block } from "@/components/browse/skeletons";
import { useMe } from "@/session/session";

import { useAction } from "./action";
import { formatCount, formatPercent, plural } from "./format";
import { isActive, lastScanLabel, scanFraction } from "./scan";
import { ACCOUNT_LIBRARIES } from "@/lib/account-links";
import { librariesPage } from "@/lib/libraries";
import { reportMovedOn } from "@/lib/canceled";

import { PagedView, ShowMore } from "./paged-view";
import { allows } from "./scope-gate";
import { Cell, Column, StatusDot, Table, TableHead } from "./table";
import type { Library, LibraryDetail, Scan } from "./types";

/** Where an admin creates, renames, re-folders, and shares libraries: the account client (D57). */
export const accountLibraryHref = (library?: Library["libraryId"]): string =>
  library === undefined ? ACCOUNT_LIBRARIES : `${ACCOUNT_LIBRARIES}/${library}`;

/** Whether the movies admin lists `library`: a movies library the person may scan and fix. */
const editable = (library: Library): boolean =>
  library.kind === "movies" && library.level !== "view";

function LibrariesTableSkeleton() {
  return (
    <div aria-hidden className="flex min-w-0 flex-col overflow-x-auto">
      <div className="flex h-9 items-center gap-3 border-b border-hairline px-3">
        <Block tone="bar" className="h-3 w-12 rounded-bar" />
        <Block tone="bar" className="ml-28 h-3 w-12 rounded-bar" />
      </div>
      {[0, 1, 2].map((row) => (
        <div key={row} className="flex h-11 items-center gap-3 px-3">
          <Block tone="bar" className="h-4 w-40 rounded-bar" />
          <Block tone="bar" className="h-3.5 min-w-50 flex-1 rounded-bar" />
          <Block tone="bar" className="h-3.5 w-20 rounded-bar" />
          <Block tone="bar" className="ml-17 h-3.5 w-24 rounded-bar" />
          <Block tone="bar" className="ml-6 h-3.5 w-16 rounded-bar" />
          <Block tone="bar" className="ml-9 h-4 w-16 rounded-bar" />
        </div>
      ))}
    </div>
  );
}

/** The libraries screen while its first page of libraries loads. */
export function LibrariesSkeleton() {
  return (
    <div aria-busy className="flex flex-col gap-6">
      <PageHeader title="Libraries" />
      <LibrariesTableSkeleton />
    </div>
  );
}

/**
 * Libraries and scans: every movies library this person may edit, with its folders, size, last
 * scan, and live scan progress. Admins make and share libraries in the account client.
 */
export function LibrariesScreen() {
  const platform = usePlatform();
  const me = useMe();
  const now = useNow(10_000);
  const admin = me !== null && allows(me, "admin");

  const libraries = usePages(platform.core.libraries.list, librariesPage);
  const list = libraries.status === "ready" ? libraries.rows.filter(editable) : [];

  const scanAll = useAction(
    async () => {
      const scans = await Promise.all(
        list.map((library) => platform.core.libraries.scan({ libraryId: library.libraryId })),
      );

      return scans.filter((scan) => scan.created).length;
    },
    {
      success: (count) =>
        count === 0
          ? "Every library is already scanning"
          : `Scanning ${formatCount(count)} ${count === 1 ? "library" : "libraries"}`,
    },
  );

  return (
    <>
      <PageHeader
        title="Libraries"
        actions={
          <>
            <Button
              variant="raised"
              size="xs"
              disabled={scanAll.pending || list.length === 0}
              onClick={() => void scanAll.run()}
            >
              <RotateCwIcon strokeWidth={1.75} aria-hidden />
              Scan all
            </Button>
            {admin ? (
              <a
                href={accountLibraryHref()}
                className={cn(buttonVariants({ size: "xs" }), "font-semibold")}
              >
                Manage in account
              </a>
            ) : null}
          </>
        }
      />
      <PagedView list={libraries} loading={<LibrariesTableSkeleton />}>
        {({ next }) => (
          <>
            {list.length === 0 && next.kind === "done" ? (
              <p className="font-sans text-body/body text-text-muted">
                No movies library is shared with you to manage.
              </p>
            ) : (
              <Table label="Libraries">
                <TableHead>
                  <Column className="w-40">Name</Column>
                  <Column className="min-w-50 flex-1">Path</Column>
                  <Column className="w-37">Items</Column>
                  <Column className="w-30">Last scan</Column>
                  <Column className="w-25">Status</Column>
                  <Column className="w-22" />
                </TableHead>
                {list.map((library) => (
                  <LibraryRow key={library.libraryId} library={library} now={now} />
                ))}
              </Table>
            )}
            <ShowMore next={next} />
          </>
        )}
      </PagedView>
    </>
  );
}

function ScanStatus({ scan }: { readonly scan: Scan | null }) {
  if (isActive(scan)) {
    return (
      <>
        <Spinner className="size-3 text-text" />
        <span className="font-sans text-label/label text-text">
          {scan?.status === "queued"
            ? "Queued"
            : scan?.canceling === true
              ? "Canceling"
              : "Scanning"}
        </span>
      </>
    );
  }

  if (scan?.status === "failed") {
    return (
      <>
        <StatusDot tone="danger" />
        <span className="font-sans text-label/label text-danger">Failed</span>
      </>
    );
  }

  return <span className="font-sans text-label/label text-text-muted">Ready</span>;
}

function LibraryRow({ library, now }: { readonly library: Library; readonly now: number }) {
  const platform = usePlatform();
  const query = usePlatformQuery(platform.core.libraries.get, { libraryId: library.libraryId });
  const detail: LibraryDetail | null = query.status === "success" ? query.data : null;
  const scan = detail?.scan ?? null;
  const active = isActive(scan);
  const startScan = useAction(() => platform.core.libraries.scan({ libraryId: library.libraryId }));

  const stopScan = useAction(
    (seen: Pick<Scan, "jobId" | "attempt">) =>
      platform.core.libraries.cancelScan({ jobId: seen.jobId, attempt: seen.attempt }),
    { onSuccess: (answer) => reportMovedOn([answer], "scan") },
  );

  const running = scan?.status === "running" ? scan : null;
  const fraction = running === null ? null : scanFraction(running);

  return (
    <tbody className={cn("flex flex-col rounded-control", active && "bg-surface-raised/55")}>
      <tr className="group relative flex h-11 shrink-0 items-center gap-3 rounded-control px-3 transition-colors hover:bg-surface-raised/60">
        <Cell className="flex w-40 items-center">
          <Link
            to="/admin/libraries/$libraryId"
            params={{ libraryId: library.libraryId }}
            className="truncate font-sans text-label/label font-semibold text-text after:absolute after:inset-0"
          >
            {library.name}
          </Link>
        </Cell>
        <Cell className="min-w-50 flex-1 truncate font-mono text-caption/caption text-text-muted">
          {detail?.folders?.join(", ") ?? ""}
        </Cell>
        <Cell className="w-37 font-mono text-caption/caption text-text">
          {detail?.items === null || detail?.items === undefined
            ? ""
            : plural(detail.items, "title")}
        </Cell>
        <Cell className="w-30 font-mono text-caption/caption text-text-muted">
          {detail === null ? "" : lastScanLabel(scan, now)}
        </Cell>
        <Cell className="flex w-25 items-center gap-1.5">
          {detail === null ? null : <ScanStatus scan={scan} />}
        </Cell>
        <Cell className="flex w-22 items-center justify-end gap-2">
          {active && scan !== null && !scan.canceling ? (
            <button
              type="button"
              disabled={stopScan.pending}
              onClick={() => void stopScan.run(scan)}
              aria-label={`Cancel the scan of ${library.name}`}
              className="relative z-10 cursor-pointer font-sans text-label/label font-semibold text-text-muted hover:text-text"
            >
              Cancel
            </button>
          ) : (
            <button
              type="button"
              disabled={startScan.pending}
              onClick={() => void startScan.run()}
              aria-label={`Scan ${library.name} now`}
              className="relative z-10 cursor-pointer font-sans text-label/label font-semibold whitespace-nowrap text-text hover:text-accent"
            >
              Scan now
            </button>
          )}
          <ChevronRightIcon
            className="size-4 shrink-0 text-text-muted transition-transform group-hover:translate-x-0.5 group-hover:text-text"
            strokeWidth={1.75}
            aria-hidden
          />
        </Cell>
      </tr>
      {running === null ? null : (
        <tr>
          <td colSpan={6} className="flex flex-col gap-2 px-3 pb-3.5">
            <div className="flex items-center gap-3">
              <ProgressBar
                tone="surface"
                value={fraction ?? 0}
                label={`${library.name} scan progress`}
                className="flex-1 rounded-pill bg-hairline [&>div]:rounded-pill"
              />
              <span className="w-55 shrink-0 text-right font-mono text-caption/caption text-text">
                {running.done === null
                  ? ""
                  : running.total === null
                    ? `${formatCount(running.done)} files`
                    : `${formatCount(running.done)} / ${formatCount(running.total)} files · ${formatPercent(fraction ?? 0)}`}
              </span>
            </div>
            {running.message === null ? null : (
              <span className="truncate font-mono text-caption/caption text-text-muted">
                {running.message}
              </span>
            )}
          </td>
        </tr>
      )}
    </tbody>
  );
}
