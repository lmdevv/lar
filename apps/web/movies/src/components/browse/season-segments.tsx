import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import { Dialog, DialogBody, DialogContent } from "@lar-media/ui/components/dialog";
import { retryOf, useAllPages } from "@lar-media/ui/lib/pages";
import { Link } from "@tanstack/react-router";
import { ScissorsIcon } from "lucide-react";
import { useRef, useState } from "react";
import type { ReactNode } from "react";

import type { TitleId } from "@/lib/catalog";
import { segmentOrigin, segmentRange } from "@/lib/segment-edits";
import { watchSearch } from "./play-target";

interface Season {
  readonly titleId: TitleId;
  readonly seasonNumber: number;
}

function Audit({ titleId, seasonNumber }: Season) {
  const platform = usePlatform();

  const episodes = useAllPages(platform.movies.segments.season, (paginationOpts) => ({
    titleId,
    seasonNumber,
    paginationOpts,
  }));

  const retry = retryOf(episodes);

  return (
    <DialogBody className="gap-4 text-label/label">
      <p className="text-text-muted">
        Open a file in the player and choose Edit segments to adjust its timing.
      </p>
      {episodes.status === "loading" ? <p role="status">Loading segments…</p> : null}
      {episodes.status === "ready" ? (
        <ol className="divide-y divide-hairline">
          {episodes.rows.map((episode) => (
            <li key={episode.episodeId} className="flex flex-col gap-2 py-4">
              <h3 className="font-semibold">
                {episode.episodeNumber}. {episode.name}
              </h3>
              {episode.files.length === 0 ? <p className="text-text-muted">File missing</p> : null}
              {episode.files.map((file, index) => (
                <div
                  key={file.fileId}
                  className="flex flex-col gap-2 rounded-control bg-surface-raised p-3"
                >
                  <Link
                    to="/watch/$titleId"
                    params={{ titleId }}
                    search={watchSearch(episode.episodeId, true, file.fileId)}
                    className="w-fit break-all underline underline-offset-4"
                  >
                    {file.versionName ?? `Version ${index + 1}`}
                  </Link>
                  {file.segments.length === 0 ? (
                    <p className="text-text-muted">No segments</p>
                  ) : null}
                  {file.segments.map((row) => (
                    <p
                      key={row.startMs}
                      className="flex flex-wrap justify-between gap-1 tabular-nums"
                    >
                      <span className="capitalize">
                        {row.kind === "credits" && row.final ? "Final credits" : row.kind} ·{" "}
                        {segmentRange(row)}
                      </span>
                      <span className="text-text-muted capitalize">
                        {segmentOrigin(row, file.seed)}
                      </span>
                    </p>
                  ))}
                  {file.suppressed.map((row) => (
                    <p key={row.kind + segmentRange(row)} className="text-text-muted tabular-nums">
                      Hidden {row.kind} · {segmentRange(row)}
                    </p>
                  ))}
                </div>
              ))}
            </li>
          ))}
        </ol>
      ) : null}
      {retry === null ? null : (
        <div role="alert">
          Segments didn’t load.{" "}
          <Button variant="ghost" size="xs" onClick={retry}>
            Try again
          </Button>
        </div>
      )}
    </DialogBody>
  );
}

/** Only editors can open the season's file list. Subscribe to file details while it is open. */
export function SeasonSegments({ titleId, seasonNumber }: Season): ReactNode {
  const platform = usePlatform();
  const permission = usePlatformQuery(platform.movies.segments.canEdit, { titleId });
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);

  if (permission.status !== "success" || !permission.data) return null;

  return (
    <>
      <Button ref={trigger} variant="raised" size="sm" onClick={() => setOpen(true)}>
        <ScissorsIcon aria-hidden />
        Review segments
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          title={`Season ${seasonNumber} segments`}
          finalFocus={trigger}
          className="w-180"
        >
          <Audit titleId={titleId} seasonNumber={seasonNumber} />
        </DialogContent>
      </Dialog>
    </>
  );
}
