import type { MediaSegment } from "@lar-media/contracts/segments";
import { usePlatform } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import { Dialog, DialogBody, DialogContent } from "@lar-media/ui/components/dialog";
import { Spinner } from "@lar-media/ui/components/spinner";
import { retryOf, useAllPages } from "@lar-media/ui/lib/pages";
import { cn } from "@lar-media/ui/lib/utils";
import { Link } from "@tanstack/react-router";
import { ArrowUpRightIcon, PlusIcon, ScissorsIcon } from "lucide-react";
import { useRef, useState } from "react";
import type { ReactNode } from "react";

import { useAction } from "@/components/admin/action";
import type { TitleId } from "@/lib/catalog";
import {
  formatSegmentInput,
  parseSegmentMs,
  planSegmentEdit,
  sameRange,
  segmentDotClass,
  segmentKindLabel,
  segmentOrigin,
  segmentRange,
} from "@/lib/segment-edits";
import type { SegmentDraft } from "@/lib/segment-edits";
import { watchSearch } from "./play-target";

interface Season {
  readonly titleId: TitleId;
  readonly seasonNumber: number;
}

type SeasonEpisodeRow = Awaited<
  ReturnType<ReturnType<typeof usePlatform>["movies"]["segments"]["season"]>
>["page"][number];

type SeasonFileRow = SeasonEpisodeRow["files"][number];

interface FileEntry {
  readonly episode: SeasonEpisodeRow;
  readonly file: SeasonFileRow;
  readonly fileIndex: number;
}

interface SegmentSelection {
  readonly fileId: SeasonFileRow["fileId"];
  readonly segment: Pick<MediaSegment, "kind" | "startMs" | "endMs">;
}

interface EditDraft {
  readonly file: SeasonFileRow;
  readonly episodeNumber: number;
  readonly episodeName: string;
  readonly original: MediaSegment | null;
  readonly start: string;
  readonly end: string;
}

const ROW_GRID =
  "-mx-2.5 grid grid-cols-1 gap-1.5 rounded-control px-2.5 py-2 transition-colors hover:bg-text/4 sm:grid-cols-[var(--spacing-42)_minmax(0,1fr)_var(--spacing-7)] sm:items-center sm:gap-3.5";

const QUIET_BUTTON =
  "inline-flex h-7 cursor-pointer items-center rounded-inner px-2 text-caption/caption font-medium text-text-muted transition-colors hover:bg-text/7 hover:text-text disabled:pointer-events-none disabled:opacity-(--opacity-disabled)";

const TIME_INPUT =
  "h-7 w-24 rounded-inner border border-hairline bg-bg px-2 font-mono text-caption/caption text-text tabular-nums transition-colors focus:border-text/40 focus:outline-none disabled:opacity-(--opacity-disabled)";

const LEGEND: ReadonlyArray<readonly [string, string]> = [
  ["bg-segment-intro", "Intro"],
  ["bg-segment-credits", "Credits"],
  ["border border-segment-credits", "Unverified"],
];

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

const median = (values: ReadonlyArray<number>): number | null => {
  const sorted = values.toSorted((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const mid = sorted[middle];

  if (mid === undefined) return null;

  return sorted.length % 2 === 1 ? mid : ((sorted[middle - 1] ?? mid) + mid) / 2;
};

const computeSeasonGuides = (entries: ReadonlyArray<FileEntry>) => {
  const introPcts: Array<number> = [];
  const introStarts: Array<number> = [];
  const introDurations: Array<number> = [];
  const creditsPcts: Array<number> = [];

  for (const { file } of entries) {
    if (file.durationMs <= 0) continue;

    for (const segment of file.segments) {
      const startPct = clamp((segment.startMs / file.durationMs) * 100, 0, 100);

      if (segment.kind === "intro") {
        introPcts.push(startPct);
        introStarts.push(segment.startMs);
        introDurations.push(segment.endMs - segment.startMs);
      } else if (segment.kind === "credits") creditsPcts.push(startPct);
    }
  }

  return {
    introStartPct: median(introPcts),
    introStartMs: median(introStarts),
    introDurationMs: median(introDurations),
    creditsStartPct: median(creditsPcts),
  };
};

type SeasonGuides = ReturnType<typeof computeSeasonGuides>;

const segmentMarkerClass = ({ kind, source }: MediaSegment): string => {
  const manual = source === "manual";

  if (kind === "intro") {
    return manual ? "bg-segment-intro" : "border border-segment-intro bg-segment-intro/45";
  }

  if (kind === "credits") {
    return manual ? "bg-segment-credits" : "border border-segment-credits bg-segment-credits/45";
  }

  return manual ? "bg-text/50" : "border border-text/50 bg-text/25";
};

const markerStyle = (segment: MediaSegment, durationMs: number) => {
  const left = durationMs > 0 ? clamp((segment.startMs / durationMs) * 100, 0, 98) : 0;
  const raw = durationMs > 0 ? ((segment.endMs - segment.startMs) / durationMs) * 100 : 2;

  return { left: `${left}%`, width: `${clamp(Math.max(2, raw), 2, 100 - left)}%` };
};

const resolveSelection = (
  entries: ReadonlyArray<FileEntry>,
  selection: SegmentSelection | null,
): (FileEntry & { readonly segment: MediaSegment }) | null => {
  if (selection !== null) {
    const entry = entries.find((candidate) => candidate.file.fileId === selection.fileId);
    const matched = entry?.file.segments.find((segment) => sameRange(segment, selection.segment));

    if (entry !== undefined && matched !== undefined) return { ...entry, segment: matched };
  }

  for (const entry of entries) {
    const [segment] = entry.file.segments;

    if (segment !== undefined) return { ...entry, segment };
  }

  return null;
};

const defaultAddIntroTimes = (file: SeasonFileRow, guides: SeasonGuides) => {
  const durationMs = Math.max(0, file.durationMs);
  const startMs = clamp(Math.round(guides.introStartMs ?? 0), 0, Math.max(0, durationMs - 3_000));
  const lengthMs = Math.max(3_000, Math.round(guides.introDurationMs ?? 30_000));

  return {
    start: formatSegmentInput(startMs),
    end: formatSegmentInput(clamp(startMs + lengthMs, startMs, durationMs)),
  };
};

const draftFor = (
  entry: FileEntry,
  original: MediaSegment | null,
  guides: SeasonGuides,
): EditDraft => ({
  file: entry.file,
  episodeNumber: entry.episode.episodeNumber,
  episodeName: entry.episode.name,
  original,
  ...(original === null
    ? defaultAddIntroTimes(entry.file, guides)
    : { start: formatSegmentInput(original.startMs), end: formatSegmentInput(original.endMs) }),
});

const buildDraft = (
  file: SeasonFileRow,
  original: MediaSegment | null,
  start: string,
  end: string,
): SegmentDraft => {
  const kind = original?.kind ?? "intro";
  const trimmedEnd = end.trim();

  return {
    kind,
    start: start.trim(),
    end: trimmedEnd,
    final: kind === "credits" && parseSegmentMs(trimmedEnd) === file.durationMs,
    seed: original?.kind === "intro" && original.source === "manual" && file.seed,
  };
};

function EpisodeLabel({
  episode,
  detail,
  muted = false,
}: {
  readonly episode: SeasonEpisodeRow;
  readonly detail?: string | undefined;
  readonly muted?: boolean | undefined;
}) {
  return (
    <div className="flex min-w-0 items-baseline gap-2">
      <span className="w-5 shrink-0 text-right font-mono text-caption/caption text-text-muted/70 tabular-nums">
        {episode.episodeNumber}
      </span>
      <div className="flex min-w-0 flex-col">
        <span
          title={episode.name}
          className={cn(
            "truncate text-label/label",
            muted ? "text-text-muted" : "font-medium text-text",
          )}
        >
          {episode.name}
        </span>
        {detail === undefined ? null : (
          <span className="truncate text-micro/caption text-text-muted">{detail}</span>
        )}
      </div>
    </div>
  );
}

function QuietButton({
  children,
  disabled,
  expanded,
  onClick,
}: {
  readonly children: ReactNode;
  readonly disabled?: boolean | undefined;
  readonly expanded?: boolean | undefined;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={expanded}
      disabled={disabled}
      onClick={onClick}
      className={QUIET_BUTTON}
    >
      {children}
    </button>
  );
}

function Audit({ titleId, seasonNumber }: Season) {
  const platform = usePlatform();

  const episodes = useAllPages(platform.movies.segments.season, (paginationOpts) => ({
    titleId,
    seasonNumber,
    paginationOpts,
  }));

  const retry = retryOf(episodes);
  const [selection, setSelection] = useState<SegmentSelection | null>(null);
  const [editDraft, setEditDraft] = useState<EditDraft | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  const editAction = useAction(platform.movies.segments.edit, { quiet: true });

  const rows = episodes.status === "ready" ? episodes.rows : [];

  const fileEntries: ReadonlyArray<FileEntry> = rows.flatMap((episode) =>
    episode.files.map((file, fileIndex) => ({ episode, file, fileIndex })),
  );

  const guides = computeSeasonGuides(fileEntries);
  const guideLines = [guides.introStartPct, guides.creditsStartPct].filter((pct) => pct !== null);
  const resolved = resolveSelection(fileEntries, selection);

  const suppressedEntries = fileEntries.flatMap(({ episode, file }) =>
    file.suppressed.map((interval) => ({ episode, file, interval })),
  );

  if (showHidden && suppressedEntries.length === 0) setShowHidden(false);

  const liveEntry =
    editDraft === null
      ? undefined
      : fileEntries.find((entry) => entry.file.fileId === editDraft.file.fileId);

  const stale =
    editDraft !== null &&
    !editAction.pending &&
    liveEntry?.file.revision !== editDraft.file.revision;

  const clearFeedback = (): void => {
    setValidationError(null);
    editAction.reset();
  };

  const selectSegment = (file: SeasonFileRow, segment: MediaSegment): void => {
    setSelection({ fileId: file.fileId, segment });
    setEditDraft(null);
    clearFeedback();
  };

  const beginEdit = (entry: FileEntry, original: MediaSegment | null): void => {
    setEditDraft(draftFor(entry, original, guides));
    clearFeedback();
  };

  const reloadDraft = (): void => {
    if (editDraft === null) return;

    clearFeedback();

    if (liveEntry === undefined) {
      setEditDraft(null);

      return;
    }

    const { original } = editDraft;

    if (original === null) {
      const existingIntro = liveEntry.file.segments.find((segment) => segment.kind === "intro");

      if (existingIntro !== undefined) {
        setSelection({ fileId: liveEntry.file.fileId, segment: existingIntro });
        setEditDraft(null);
      } else {
        setEditDraft(draftFor(liveEntry, null, guides));
      }

      return;
    }

    const matched = liveEntry.file.segments.find((segment) => sameRange(segment, original));

    setEditDraft(matched === undefined ? null : draftFor(liveEntry, matched, guides));
  };

  const apply = async (file: SeasonFileRow, change: Parameters<typeof planSegmentEdit>[1]) => {
    if (editAction.pending) return undefined;

    const plan = planSegmentEdit(file, change);

    if ("error" in plan) {
      setValidationError(plan.error);

      return undefined;
    }

    setValidationError(null);

    const saved = await editAction.run({
      fileId: file.fileId,
      revision: file.revision,
      ...plan.changes,
    });

    return saved === undefined ? undefined : plan.changes;
  };

  const saveInlineEdit = async (): Promise<void> => {
    if (editDraft === null || stale) return;

    const draft = buildDraft(editDraft.file, editDraft.original, editDraft.start, editDraft.end);

    const changes = await apply(editDraft.file, {
      action: "save",
      draft,
      original: editDraft.original,
    });

    if (changes === undefined) return;

    const savedManual = changes.segments.at(-1);

    if (savedManual !== undefined) {
      setSelection({ fileId: editDraft.file.fileId, segment: savedManual });
    }

    setEditDraft(null);
  };

  const removeSelected = async (): Promise<void> => {
    if (resolved === null) return;

    const changes = await apply(resolved.file, { action: "remove", original: resolved.segment });

    if (changes !== undefined) setSelection(null);
  };

  const inspectorError = validationError ?? editAction.error ?? null;
  const footerAlert = stale ? "Segments changed. Reload to continue." : inspectorError;

  const hiddenToggle =
    suppressedEntries.length > 0 ? (
      <QuietButton expanded={showHidden} onClick={() => setShowHidden((previous) => !previous)}>
        Hidden ({suppressedEntries.length})
      </QuietButton>
    ) : null;

  return (
    <DialogBody className="min-h-0 flex-1 gap-0 overflow-hidden p-0 text-label/label">
      {episodes.status === "loading" ? (
        <div role="status" className="flex flex-1 items-center gap-2 px-6 py-6 text-text-muted">
          <Spinner />
          <span>Loading segments…</span>
        </div>
      ) : null}

      {episodes.status === "ready" ? (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 pt-1 pb-3.5">
          <div className="relative">
            {guideLines.length > 0 ? (
              <div
                aria-hidden
                className="pointer-events-none absolute inset-0 hidden sm:grid sm:grid-cols-[var(--spacing-42)_minmax(0,1fr)_var(--spacing-7)] sm:gap-3.5"
              >
                <div />
                <div className="relative h-full">
                  {guideLines.map((pct, index) => (
                    <span
                      key={index}
                      className="absolute inset-y-0 border-l border-text/6"
                      style={{ left: `${pct}%` }}
                    />
                  ))}
                </div>
                <div />
              </div>
            ) : null}

            <ol className="relative flex flex-col gap-0.5">
              {rows.map((episode) =>
                episode.files.length === 0 ? (
                  <li key={episode.episodeId} className={ROW_GRID}>
                    <EpisodeLabel episode={episode} muted />
                    <span className="text-caption/caption text-text-muted">File missing</span>
                    <span aria-hidden className="hidden sm:block" />
                  </li>
                ) : (
                  episode.files.map((file, fileIndex) => {
                    const entry: FileEntry = { episode, file, fileIndex };
                    const hasIntro = file.segments.some((segment) => segment.kind === "intro");

                    const isDraftSelected =
                      editDraft !== null &&
                      editDraft.original === null &&
                      editDraft.file.fileId === file.fileId;

                    const versionLabel =
                      episode.files.length > 1
                        ? (file.versionName ?? `Version ${fileIndex + 1}`)
                        : undefined;

                    return (
                      <li
                        key={`${episode.episodeId}:${file.fileId}`}
                        className={cn("group/row", ROW_GRID)}
                      >
                        <EpisodeLabel episode={episode} detail={versionLabel} />

                        <div className="relative flex h-5 w-full items-center">
                          <div className="relative h-1 w-full rounded-pill bg-text/10">
                            {file.segments.map((segment) => {
                              const isSelected =
                                editDraft !== null
                                  ? editDraft.original !== null &&
                                    editDraft.file.fileId === file.fileId &&
                                    sameRange(editDraft.original, segment)
                                  : resolved !== null &&
                                    resolved.file.fileId === file.fileId &&
                                    sameRange(resolved.segment, segment);

                              return (
                                <button
                                  key={`${segment.kind}:${segment.startMs}:${segment.endMs}`}
                                  type="button"
                                  aria-label={`${segmentKindLabel(segment)} for episode ${episode.episodeNumber}, ${segmentRange(segment)}`}
                                  aria-pressed={isSelected}
                                  onClick={() => selectSegment(file, segment)}
                                  style={markerStyle(segment, file.durationMs)}
                                  className={cn(
                                    "absolute -inset-y-0.75 cursor-pointer rounded-pill transition-transform before:absolute before:inset-x-0 before:-inset-y-2 hover:z-10 hover:scale-y-125",
                                    segmentMarkerClass(segment),
                                    isSelected &&
                                      "z-20 ring-2 ring-text ring-offset-2 ring-offset-surface",
                                  )}
                                />
                              );
                            })}

                            {guides.introStartPct !== null && !hasIntro && file.durationMs > 0 ? (
                              <button
                                type="button"
                                aria-label={`Add intro for episode ${episode.episodeNumber}`}
                                aria-pressed={isDraftSelected}
                                onClick={() => beginEdit(entry, null)}
                                style={{ left: `${clamp(guides.introStartPct, 0, 90)}%` }}
                                className={cn(
                                  "absolute -inset-y-1.25 flex w-5 cursor-pointer items-center justify-center rounded-pill border border-dashed border-text/25 bg-surface text-text-muted opacity-70 transition-colors group-hover/row:border-segment-intro group-hover/row:bg-segment-intro/15 group-hover/row:text-segment-intro group-hover/row:opacity-100 hover:border-segment-intro hover:bg-segment-intro/15 hover:text-segment-intro hover:opacity-100",
                                  isDraftSelected &&
                                    "z-20 border-segment-intro bg-segment-intro/15 text-segment-intro opacity-100 ring-2 ring-text ring-offset-2 ring-offset-surface",
                                )}
                              >
                                <PlusIcon className="size-3" strokeWidth={2} aria-hidden />
                              </button>
                            ) : null}
                          </div>
                        </div>

                        <Link
                          to="/watch/$titleId"
                          params={{ titleId }}
                          search={watchSearch(episode.episodeId, true, file.fileId)}
                          aria-label={`Open ${episode.name} in player`}
                          title={`Open ${episode.name} in player`}
                          className="flex size-7 shrink-0 items-center justify-center justify-self-end rounded-inner text-text-muted transition-colors hover:bg-text/8 hover:text-text"
                        >
                          <ArrowUpRightIcon className="size-3.5" strokeWidth={1.75} aria-hidden />
                        </Link>
                      </li>
                    );
                  })
                ),
              )}
            </ol>
          </div>
        </div>
      ) : null}

      {retry === null ? null : (
        <div role="alert" className="shrink-0 border-t border-hairline px-6 py-3">
          Segments didn’t load.{" "}
          <Button variant="ghost" size="xs" onClick={retry}>
            Try again
          </Button>
        </div>
      )}

      {episodes.status === "ready" ? (
        <div className="flex shrink-0 flex-col gap-2.5 border-t border-hairline bg-text/2 px-5 py-3">
          {showHidden && suppressedEntries.length > 0 ? (
            <div className="flex flex-col gap-1.5 rounded-control border border-hairline bg-surface p-2.5">
              <p className="text-caption/caption font-medium text-text-muted">Hidden detections</p>
              <div className="flex max-h-40 flex-col gap-1 overflow-y-auto">
                {suppressedEntries.map(({ episode, file, interval }) => (
                  <div
                    key={`${file.fileId}:${interval.kind}:${interval.startMs}:${interval.endMs}`}
                    className="flex flex-wrap items-center justify-between gap-2 text-caption/caption"
                  >
                    <span className="min-w-0 truncate text-text-muted tabular-nums">
                      <span className="font-mono">{episode.episodeNumber}.</span>{" "}
                      <span className="capitalize">{interval.kind}</span> ·{" "}
                      <span className="font-mono">{segmentRange(interval)}</span>
                    </span>
                    <QuietButton
                      disabled={editAction.pending}
                      onClick={() => void apply(file, { action: "restore", original: interval })}
                    >
                      Allow again
                    </QuietButton>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {editDraft !== null ? (
            <form
              className="flex flex-wrap items-center justify-between gap-2.5"
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                void saveInlineEdit();
              }}
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2 text-caption/caption">
                <span
                  aria-hidden
                  className={cn(
                    "size-1.5 shrink-0 rounded-pill",
                    segmentDotClass(editDraft.original?.kind ?? "intro"),
                  )}
                />
                <span className="truncate font-medium text-text">
                  {editDraft.episodeNumber}. {editDraft.episodeName} ·{" "}
                  {editDraft.original === null ? "Add intro" : segmentKindLabel(editDraft.original)}
                </span>
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    aria-label="Start"
                    inputMode="text"
                    value={editDraft.start}
                    disabled={editAction.pending}
                    onChange={(event) => {
                      setEditDraft({ ...editDraft, start: event.target.value });
                      setValidationError(null);
                    }}
                    className={TIME_INPUT}
                  />
                  <span aria-hidden className="text-text-muted/60">
                    –
                  </span>
                  <input
                    type="text"
                    aria-label="End"
                    inputMode="text"
                    value={editDraft.end}
                    disabled={editAction.pending}
                    onChange={(event) => {
                      setEditDraft({ ...editDraft, end: event.target.value });
                      setValidationError(null);
                    }}
                    className={TIME_INPUT}
                  />
                </div>
              </div>

              <div className="flex items-center gap-1.5">
                {stale ? (
                  <QuietButton disabled={editAction.pending} onClick={reloadDraft}>
                    Reload
                  </QuietButton>
                ) : null}
                <QuietButton
                  disabled={editAction.pending}
                  onClick={() => {
                    setEditDraft(null);
                    clearFeedback();
                  }}
                >
                  Cancel
                </QuietButton>
                <button
                  type="submit"
                  disabled={editAction.pending || stale}
                  className="inline-flex h-7 cursor-pointer items-center rounded-inner bg-text px-3 text-caption/caption font-semibold text-bg transition-opacity hover:opacity-90 disabled:pointer-events-none disabled:opacity-(--opacity-disabled)"
                >
                  {editAction.pending ? "Saving…" : "Save"}
                </button>
              </div>
            </form>
          ) : resolved === null ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-caption/caption text-text-muted">
                No segments detected in this season yet.
              </p>
              {hiddenToggle}
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div
                title={segmentOrigin(resolved.segment, resolved.file.seed)}
                className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-caption/caption"
              >
                <span
                  aria-hidden
                  className={cn(
                    "size-1.5 shrink-0 rounded-pill",
                    segmentDotClass(resolved.segment.kind),
                  )}
                />
                <span className="truncate font-medium text-text">
                  {resolved.episode.episodeNumber}. {resolved.episode.name} ·{" "}
                  {segmentKindLabel(resolved.segment)}
                </span>
                {resolved.episode.files.length > 1 ? (
                  <span className="text-text-muted">
                    {resolved.file.versionName ?? `Version ${resolved.fileIndex + 1}`}
                  </span>
                ) : null}
                <span className="font-mono text-text-muted tabular-nums">
                  {segmentRange(resolved.segment)}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {hiddenToggle}
                <QuietButton
                  disabled={editAction.pending}
                  onClick={() => beginEdit(resolved, resolved.segment)}
                >
                  Edit times
                </QuietButton>
                <QuietButton disabled={editAction.pending} onClick={() => void removeSelected()}>
                  {resolved.segment.source === "manual" ? "Remove" : "Hide"}
                </QuietButton>
                <Link
                  to="/watch/$titleId"
                  params={{ titleId }}
                  search={watchSearch(resolved.episode.episodeId, true, resolved.file.fileId)}
                  className="inline-flex h-7 items-center gap-1 rounded-control border border-hairline bg-surface-raised px-2.5 text-caption/caption font-medium text-text transition-colors hover:bg-text/10"
                >
                  <span>Open in player</span>
                  <ArrowUpRightIcon className="size-3.5" strokeWidth={1.75} aria-hidden />
                </Link>
              </div>
            </div>
          )}

          {footerAlert === null ? null : (
            <p role="alert" className="text-caption/caption text-danger">
              {footerAlert}
            </p>
          )}
        </div>
      ) : null}
    </DialogBody>
  );
}

export function SeasonSegments({ titleId, seasonNumber }: Season): ReactNode {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);

  return (
    <>
      <Button
        ref={trigger}
        variant="ghost"
        size="sm"
        className="hidden h-9 gap-1.5 border-transparent px-3 font-medium text-text-muted hover:border-hairline hover:bg-text/6 hover:text-text md:inline-flex pointer-coarse:hidden short:hidden"
        onClick={() => setOpen(true)}
      >
        <ScissorsIcon strokeWidth={1.75} aria-hidden />
        Review segments
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          title={`Season ${seasonNumber} segments`}
          headerAside={
            <div className="hidden items-center gap-3.5 text-caption/caption text-text-muted sm:flex">
              {LEGEND.map(([dot, label]) => (
                <span key={label} className="inline-flex items-center gap-1.5">
                  <span aria-hidden className={cn("size-1.5 rounded-pill", dot)} />
                  {label}
                </span>
              ))}
            </div>
          }
          finalFocus={trigger}
          className="max-h-[min(78dvh,var(--spacing-subtitle-dialog))] w-180 overflow-hidden"
        >
          <Audit titleId={titleId} seasonNumber={seasonNumber} />
        </DialogContent>
      </Dialog>
    </>
  );
}
