import type { MediaSegment } from "@lar-media/contracts/segments";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import { Dialog, DialogBody, DialogContent } from "@lar-media/ui/components/dialog";
import { Spinner } from "@lar-media/ui/components/spinner";
import { retryOf, useAllPages } from "@lar-media/ui/lib/pages";
import { formatTimecode } from "@lar-media/ui/lib/timecode";
import { cn } from "@lar-media/ui/lib/utils";
import { Link } from "@tanstack/react-router";
import { ArrowUpRightIcon, PlusIcon, ScissorsIcon } from "lucide-react";
import { useRef, useState } from "react";
import type { ReactNode } from "react";

import { useAction } from "@/components/admin/action";
import type { TitleId } from "@/lib/catalog";
import { planSegmentEdit, segmentOrigin, segmentRange } from "@/lib/segment-edits";
import type { SegmentDraft } from "@/lib/segment-edits";
import { watchSearch } from "./play-target";

interface Season {
  readonly titleId: TitleId;
  readonly seasonNumber: number;
}

type SeasonQueryResult = Awaited<
  ReturnType<ReturnType<typeof usePlatform>["movies"]["segments"]["season"]>
>;

type SeasonEpisodeRow = SeasonQueryResult["page"][number];

type SeasonFileRow = SeasonEpisodeRow["files"][number];

type SuppressedInterval = SeasonFileRow["suppressed"][number];

type Selection =
  | {
      readonly kind: "segment";
      readonly fileId: SeasonFileRow["fileId"];
      readonly segmentKind: MediaSegment["kind"];
      readonly startMs: number;
      readonly endMs: number;
    }
  | {
      readonly kind: "add-intro";
      readonly fileId: SeasonFileRow["fileId"];
    };

type ResolvedSelection =
  | {
      readonly kind: "segment";
      readonly episode: SeasonEpisodeRow;
      readonly file: SeasonFileRow;
      readonly fileIndex: number;
      readonly segment: MediaSegment;
    }
  | {
      readonly kind: "add-intro";
      readonly episode: SeasonEpisodeRow;
      readonly file: SeasonFileRow;
      readonly fileIndex: number;
    };

interface InlineTimes {
  readonly key: string;
  readonly start: string;
  readonly end: string;
}

interface SeasonGuides {
  readonly introStartPct: number | null;
  readonly introStartMs: number | null;
  readonly introDurationMs: number | null;
  readonly creditsStartPct: number | null;
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

const median = (values: ReadonlyArray<number>): number | null => {
  if (values.length === 0) return null;

  const sorted = values.toSorted((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);

  if (sorted.length % 2 === 1) return sorted[middle] ?? null;

  const lower = sorted[middle - 1];
  const upper = sorted[middle];

  return lower === undefined || upper === undefined ? null : (lower + upper) / 2;
};

const computeSeasonGuides = (episodes: ReadonlyArray<SeasonEpisodeRow>): SeasonGuides => {
  const introStartPcts: Array<number> = [];
  const introStartMs: Array<number> = [];
  const introDurationMs: Array<number> = [];
  const creditsStartPcts: Array<number> = [];

  for (const episode of episodes) {
    for (const file of episode.files) {
      if (file.durationMs <= 0) continue;

      for (const segment of file.segments) {
        const startPct = clamp((segment.startMs / file.durationMs) * 100, 0, 100);

        if (segment.kind === "intro") {
          introStartPcts.push(startPct);
          introStartMs.push(segment.startMs);
          introDurationMs.push(segment.endMs - segment.startMs);
        } else if (segment.kind === "credits") {
          creditsStartPcts.push(startPct);
        }
      }
    }
  }

  return {
    introStartPct: median(introStartPcts),
    introStartMs: median(introStartMs),
    introDurationMs: median(introDurationMs),
    creditsStartPct: median(creditsStartPcts),
  };
};

const segmentKindLabel = (
  segment: Pick<MediaSegment, "kind"> & { readonly final?: boolean },
): string => {
  if (segment.kind === "credits" && segment.final === true) return "Final credits";

  return segment.kind.charAt(0).toUpperCase() + segment.kind.slice(1);
};

const segmentMarkerClass = (segment: MediaSegment): string => {
  const manual = segment.source === "manual";

  if (segment.kind === "intro") {
    return manual ? "bg-segment-intro" : "border border-segment-intro bg-segment-intro/45";
  }

  if (segment.kind === "credits") {
    return manual ? "bg-segment-credits" : "border border-segment-credits bg-segment-credits/45";
  }

  return manual ? "bg-text/50" : "border border-text/50 bg-text/25";
};

const segmentDotClass = (kind: MediaSegment["kind"]): string => {
  if (kind === "intro") return "bg-segment-intro";

  if (kind === "credits") return "bg-segment-credits";

  return "bg-text/50";
};

const formatEditableTime = (ms: number): string => {
  const clamped = Math.max(0, Math.round(ms));
  const whole = formatTimecode(clamped / 1000);
  const subsecond = clamped % 1000;

  return subsecond === 0 ? whole : `${whole}.${String(subsecond).padStart(3, "0")}`;
};

const formatInspectorRange = (interval: {
  readonly startMs: number;
  readonly endMs: number;
}): string => {
  if (interval.startMs % 1000 !== 0 || interval.endMs % 1000 !== 0) {
    return segmentRange({ kind: "intro", startMs: interval.startMs, endMs: interval.endMs });
  }

  return `${formatTimecode(interval.startMs / 1000)} – ${formatTimecode(interval.endMs / 1000)}`;
};

const toDecimalSeconds = (value: string): string => {
  const trimmed = value.trim();

  if (/^\d+(?:\.\d{1,3})?$/u.test(trimmed)) return trimmed;

  const hms = /^(\d+):([0-5]\d):([0-5]\d)(?:\.(\d{1,3}))?$/u.exec(trimmed);

  if (hms !== null) {
    const total = Number(hms[1]) * 3600 + Number(hms[2]) * 60 + Number(hms[3]);

    return hms[4] === undefined ? String(total) : `${total}.${hms[4]}`;
  }

  const ms = /^(\d+):([0-5]\d)(?:\.(\d{1,3}))?$/u.exec(trimmed);

  if (ms !== null) {
    const total = Number(ms[1]) * 60 + Number(ms[2]);

    return ms[3] === undefined ? String(total) : `${total}.${ms[3]}`;
  }

  return trimmed;
};

const selectionKey = (resolved: ResolvedSelection): string =>
  resolved.kind === "add-intro"
    ? `add-intro:${resolved.file.fileId}`
    : `segment:${resolved.file.fileId}:${resolved.segment.kind}:${resolved.segment.startMs}:${resolved.segment.endMs}`;

const firstSegmentInSeason = (
  episodes: ReadonlyArray<SeasonEpisodeRow>,
): ResolvedSelection | null => {
  for (const episode of episodes) {
    for (const [fileIndex, file] of episode.files.entries()) {
      const [segment] = file.segments;

      if (segment !== undefined) {
        return { kind: "segment", episode, file, fileIndex, segment };
      }
    }
  }

  return null;
};

const resolveSelection = (
  episodes: ReadonlyArray<SeasonEpisodeRow>,
  selection: Selection | null,
): ResolvedSelection | null => {
  if (selection !== null) {
    for (const episode of episodes) {
      for (const [fileIndex, file] of episode.files.entries()) {
        if (file.fileId !== selection.fileId) continue;

        if (selection.kind === "add-intro") {
          if (!file.segments.some((segment) => segment.kind === "intro")) {
            return { kind: "add-intro", episode, file, fileIndex };
          }

          break;
        }

        const matched = file.segments.find(
          (segment) =>
            segment.kind === selection.segmentKind &&
            segment.startMs === selection.startMs &&
            segment.endMs === selection.endMs,
        );

        if (matched !== undefined) {
          return { kind: "segment", episode, file, fileIndex, segment: matched };
        }
      }
    }
  }

  return firstSegmentInSeason(episodes);
};

const defaultAddIntroTimes = (file: SeasonFileRow, guides: SeasonGuides) => {
  const durationMs = Math.max(0, file.durationMs);
  const startMs = clamp(Math.round(guides.introStartMs ?? 0), 0, Math.max(0, durationMs - 3_000));
  const fallbackDuration = Math.max(3_000, Math.round(guides.introDurationMs ?? 30_000));
  const endMs = clamp(startMs + fallbackDuration, startMs, durationMs);

  return {
    start: formatEditableTime(startMs),
    end: formatEditableTime(endMs),
  };
};

const buildDraft = (
  file: SeasonFileRow,
  original: MediaSegment | null,
  start: string,
  end: string,
): SegmentDraft => {
  const kind = original?.kind ?? "intro";
  const normalizedStart = toDecimalSeconds(start);
  const normalizedEnd = toDecimalSeconds(end);

  const parsedEndMs = /^\d+(?:\.\d{1,3})?$/u.test(normalizedEnd)
    ? Math.round(Number(normalizedEnd) * 1000)
    : Number.NaN;

  return {
    kind,
    start: normalizedStart,
    end: normalizedEnd,
    final: kind === "credits" && parsedEndMs === file.durationMs,
    seed: original?.kind === "intro" && original.source === "manual" && file.seed,
  };
};

function Audit({ titleId, seasonNumber }: Season) {
  const platform = usePlatform();

  const episodes = useAllPages(platform.movies.segments.season, (paginationOpts) => ({
    titleId,
    seasonNumber,
    paginationOpts,
  }));

  const retry = retryOf(episodes);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [inlineTimes, setInlineTimes] = useState<InlineTimes | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);

  const editAction = useAction(platform.movies.segments.edit, { quiet: true });

  const rows = episodes.status === "ready" ? episodes.rows : [];
  const guides = computeSeasonGuides(rows);
  const resolved = resolveSelection(rows, selection);
  const activeKey = resolved === null ? null : selectionKey(resolved);

  const editing =
    resolved !== null &&
    (resolved.kind === "add-intro" || (inlineTimes !== null && inlineTimes.key === activeKey));

  const currentStart =
    inlineTimes !== null && inlineTimes.key === activeKey
      ? inlineTimes.start
      : resolved?.kind === "add-intro"
        ? defaultAddIntroTimes(resolved.file, guides).start
        : resolved?.kind === "segment"
          ? formatEditableTime(resolved.segment.startMs)
          : "";

  const currentEnd =
    inlineTimes !== null && inlineTimes.key === activeKey
      ? inlineTimes.end
      : resolved?.kind === "add-intro"
        ? defaultAddIntroTimes(resolved.file, guides).end
        : resolved?.kind === "segment"
          ? formatEditableTime(resolved.segment.endMs)
          : "";

  const suppressedEntries: ReadonlyArray<{
    readonly episode: SeasonEpisodeRow;
    readonly file: SeasonFileRow;
    readonly interval: SuppressedInterval;
  }> = rows.flatMap((episode) =>
    episode.files.flatMap((file) =>
      file.suppressed.map((interval) => ({ episode, file, interval })),
    ),
  );

  const selectSegment = (file: SeasonFileRow, segment: MediaSegment): void => {
    setSelection({
      kind: "segment",
      fileId: file.fileId,
      segmentKind: segment.kind,
      startMs: segment.startMs,
      endMs: segment.endMs,
    });
    setInlineTimes(null);
    setValidationError(null);
    editAction.reset();
  };

  const selectAddIntro = (file: SeasonFileRow): void => {
    const defaults = defaultAddIntroTimes(file, guides);

    setSelection({ kind: "add-intro", fileId: file.fileId });
    setInlineTimes({ key: `add-intro:${file.fileId}`, ...defaults });
    setValidationError(null);
    editAction.reset();
  };

  const startEditing = (): void => {
    if (resolved === null || activeKey === null || resolved.kind !== "segment") return;

    setInlineTimes({
      key: activeKey,
      start: formatEditableTime(resolved.segment.startMs),
      end: formatEditableTime(resolved.segment.endMs),
    });
    setValidationError(null);
    editAction.reset();
  };

  const cancelEditing = (): void => {
    if (resolved?.kind === "add-intro") {
      setSelection(null);
    }

    setInlineTimes(null);
    setValidationError(null);
    editAction.reset();
  };

  const updateInlineField = (field: "start" | "end", value: string): void => {
    if (activeKey === null) return;

    setInlineTimes({
      key: activeKey,
      start: field === "start" ? value : currentStart,
      end: field === "end" ? value : currentEnd,
    });
    setValidationError(null);
  };

  const saveInlineEdit = async (): Promise<void> => {
    if (resolved === null || editAction.pending) return;

    const original = resolved.kind === "segment" ? resolved.segment : null;
    const draft = buildDraft(resolved.file, original, currentStart.trim(), currentEnd.trim());
    const plan = planSegmentEdit(resolved.file, { action: "save", draft, original });

    if ("error" in plan) {
      setValidationError(plan.error);

      return;
    }

    setValidationError(null);

    const saved = await editAction.run({
      fileId: resolved.file.fileId,
      revision: resolved.file.revision,
      ...plan.changes,
    });

    if (saved === undefined) return;

    const savedManual = plan.changes.segments.at(-1);

    if (savedManual !== undefined) {
      setSelection({
        kind: "segment",
        fileId: resolved.file.fileId,
        segmentKind: savedManual.kind,
        startMs: savedManual.startMs,
        endMs: savedManual.endMs,
      });
    }

    setInlineTimes(null);
  };

  const removeSelected = async (): Promise<void> => {
    if (resolved?.kind !== "segment" || editAction.pending) return;

    const plan = planSegmentEdit(resolved.file, { action: "remove", original: resolved.segment });

    if ("error" in plan) {
      setValidationError(plan.error);

      return;
    }

    setValidationError(null);

    const removed = await editAction.run({
      fileId: resolved.file.fileId,
      revision: resolved.file.revision,
      ...plan.changes,
    });

    if (removed !== undefined) {
      setSelection(null);
      setInlineTimes(null);
    }
  };

  const restoreSuppressed = async (
    file: SeasonFileRow,
    interval: SuppressedInterval,
  ): Promise<void> => {
    if (editAction.pending) return;

    const plan = planSegmentEdit(file, { action: "restore", original: interval });

    if ("error" in plan) {
      setValidationError(plan.error);

      return;
    }

    setValidationError(null);

    await editAction.run({
      fileId: file.fileId,
      revision: file.revision,
      ...plan.changes,
    });
  };

  const inspectorError = validationError ?? editAction.error;

  const hiddenToggle =
    suppressedEntries.length > 0 ? (
      <button
        type="button"
        aria-expanded={showHidden}
        onClick={() => setShowHidden((previous) => !previous)}
        className="inline-flex h-7 cursor-pointer items-center rounded-inner px-2 text-caption/caption font-medium text-text-muted transition-colors hover:bg-text/7 hover:text-text"
      >
        Hidden ({suppressedEntries.length})
      </button>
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
            {guides.introStartPct !== null || guides.creditsStartPct !== null ? (
              <div
                aria-hidden
                className="pointer-events-none absolute inset-0 hidden sm:grid sm:grid-cols-[var(--spacing-42)_minmax(0,1fr)_var(--spacing-7)] sm:gap-3.5"
              >
                <div />
                <div className="relative h-full">
                  {guides.introStartPct === null ? null : (
                    <span
                      className="absolute inset-y-0 border-l border-text/6"
                      style={{ left: `${guides.introStartPct}%` }}
                    />
                  )}
                  {guides.creditsStartPct === null ? null : (
                    <span
                      className="absolute inset-y-0 border-l border-text/6"
                      style={{ left: `${guides.creditsStartPct}%` }}
                    />
                  )}
                </div>
                <div />
              </div>
            ) : null}

            <ol className="relative flex flex-col gap-0.5">
              {rows.map((episode) => {
                if (episode.files.length === 0) {
                  return (
                    <li
                      key={episode.episodeId}
                      className="-mx-2.5 grid grid-cols-1 gap-1.5 rounded-control px-2.5 py-2 transition-colors hover:bg-text/4 sm:grid-cols-[var(--spacing-42)_minmax(0,1fr)_var(--spacing-7)] sm:items-center sm:gap-3.5"
                    >
                      <div className="flex min-w-0 items-baseline gap-2">
                        <span className="w-5 shrink-0 text-right font-mono text-caption/caption text-text-muted/70 tabular-nums">
                          {episode.episodeNumber}
                        </span>
                        <span
                          title={episode.name}
                          className="min-w-0 truncate text-label/label text-text-muted"
                        >
                          {episode.name}
                        </span>
                      </div>
                      <span className="text-caption/caption text-text-muted">File missing</span>
                      <span aria-hidden className="hidden sm:block" />
                    </li>
                  );
                }

                return episode.files.map((file, fileIndex) => {
                  const hasIntro = file.segments.some((segment) => segment.kind === "intro");

                  const isDraftSelected =
                    resolved?.kind === "add-intro" && resolved.file.fileId === file.fileId;

                  return (
                    <li
                      key={`${episode.episodeId}:${file.fileId}`}
                      className="group/row -mx-2.5 grid grid-cols-1 gap-1.5 rounded-control px-2.5 py-2 transition-colors hover:bg-text/4 sm:grid-cols-[var(--spacing-42)_minmax(0,1fr)_var(--spacing-7)] sm:items-center sm:gap-3.5"
                    >
                      <div className="flex min-w-0 items-baseline gap-2">
                        <span className="w-5 shrink-0 text-right font-mono text-caption/caption text-text-muted/70 tabular-nums">
                          {episode.episodeNumber}
                        </span>
                        <div className="flex min-w-0 flex-col">
                          <span
                            title={episode.name}
                            className="truncate text-label/label font-medium text-text"
                          >
                            {episode.name}
                          </span>
                          {episode.files.length > 1 ? (
                            <span className="truncate text-micro/caption text-text-muted">
                              {file.versionName ?? `Version ${fileIndex + 1}`}
                            </span>
                          ) : null}
                        </div>
                      </div>

                      <div className="relative flex h-5 w-full items-center">
                        <div className="relative h-1 w-full rounded-pill bg-text/10">
                          {file.segments.map((segment) => {
                            const leftPct =
                              file.durationMs > 0
                                ? clamp((segment.startMs / file.durationMs) * 100, 0, 98)
                                : 0;

                            const rawWidthPct =
                              file.durationMs > 0
                                ? ((segment.endMs - segment.startMs) / file.durationMs) * 100
                                : 2;

                            const widthPct = clamp(Math.max(2, rawWidthPct), 2, 100 - leftPct);

                            const isSelected =
                              resolved?.kind === "segment" &&
                              resolved.file.fileId === file.fileId &&
                              resolved.segment.kind === segment.kind &&
                              resolved.segment.startMs === segment.startMs &&
                              resolved.segment.endMs === segment.endMs;

                            return (
                              <button
                                key={`${segment.kind}:${segment.startMs}:${segment.endMs}`}
                                type="button"
                                aria-label={`${segmentKindLabel(segment)} for episode ${episode.episodeNumber}, ${formatInspectorRange(segment)}`}
                                aria-pressed={isSelected}
                                onClick={() => selectSegment(file, segment)}
                                style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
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
                              onClick={() => selectAddIntro(file)}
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
                });
              })}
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
              <div className="flex flex-col gap-1">
                {suppressedEntries.map(({ episode, file, interval }) => (
                  <div
                    key={`${file.fileId}:${interval.kind}:${interval.startMs}:${interval.endMs}`}
                    className="flex flex-wrap items-center justify-between gap-2 text-caption/caption"
                  >
                    <span className="min-w-0 truncate text-text-muted tabular-nums">
                      <span className="font-mono">{episode.episodeNumber}.</span>{" "}
                      <span className="capitalize">{interval.kind}</span> ·{" "}
                      <span className="font-mono">{formatInspectorRange(interval)}</span>
                    </span>
                    <button
                      type="button"
                      disabled={editAction.pending}
                      onClick={() => void restoreSuppressed(file, interval)}
                      className="inline-flex h-7 cursor-pointer items-center rounded-inner px-2 text-caption/caption font-medium text-text-muted transition-colors hover:bg-text/7 hover:text-text disabled:pointer-events-none disabled:opacity-(--opacity-disabled)"
                    >
                      Allow again
                    </button>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {resolved === null ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-caption/caption text-text-muted">
                No segments detected in this season yet.
              </p>
              {hiddenToggle}
            </div>
          ) : resolved.kind === "segment" && !editing ? (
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
                  {formatInspectorRange(resolved.segment)}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {hiddenToggle}
                <button
                  type="button"
                  disabled={editAction.pending}
                  onClick={startEditing}
                  className="inline-flex h-7 cursor-pointer items-center rounded-inner px-2 text-caption/caption font-medium text-text-muted transition-colors hover:bg-text/7 hover:text-text disabled:pointer-events-none disabled:opacity-(--opacity-disabled)"
                >
                  Edit times
                </button>
                <button
                  type="button"
                  disabled={editAction.pending}
                  onClick={() => void removeSelected()}
                  className="inline-flex h-7 cursor-pointer items-center rounded-inner px-2 text-caption/caption font-medium text-text-muted transition-colors hover:bg-text/7 hover:text-text disabled:pointer-events-none disabled:opacity-(--opacity-disabled)"
                >
                  {resolved.segment.source === "manual" ? "Remove" : "Hide"}
                </button>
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
          ) : (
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
                    resolved.kind === "add-intro"
                      ? "bg-segment-intro"
                      : segmentDotClass(resolved.segment.kind),
                  )}
                />
                <span className="truncate font-medium text-text">
                  {resolved.episode.episodeNumber}. {resolved.episode.name} ·{" "}
                  {resolved.kind === "add-intro" ? "Add intro" : segmentKindLabel(resolved.segment)}
                </span>
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    aria-label="Start"
                    inputMode="text"
                    value={currentStart}
                    disabled={editAction.pending}
                    onChange={(event) => updateInlineField("start", event.target.value)}
                    className="h-7 w-24 rounded-inner border border-hairline bg-bg px-2 font-mono text-caption/caption text-text tabular-nums transition-colors focus:border-text/40 focus:outline-none disabled:opacity-(--opacity-disabled)"
                  />
                  <span aria-hidden className="text-text-muted/60">
                    –
                  </span>
                  <input
                    type="text"
                    aria-label="End"
                    inputMode="text"
                    value={currentEnd}
                    disabled={editAction.pending}
                    onChange={(event) => updateInlineField("end", event.target.value)}
                    className="h-7 w-24 rounded-inner border border-hairline bg-bg px-2 font-mono text-caption/caption text-text tabular-nums transition-colors focus:border-text/40 focus:outline-none disabled:opacity-(--opacity-disabled)"
                  />
                </div>
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={editAction.pending}
                  onClick={cancelEditing}
                  className="inline-flex h-7 cursor-pointer items-center rounded-inner px-2 text-caption/caption font-medium text-text-muted transition-colors hover:bg-text/7 hover:text-text disabled:pointer-events-none disabled:opacity-(--opacity-disabled)"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={editAction.pending}
                  className="inline-flex h-7 cursor-pointer items-center rounded-inner bg-text px-3 text-caption/caption font-semibold text-bg transition-opacity hover:opacity-90 disabled:pointer-events-none disabled:opacity-(--opacity-disabled)"
                >
                  {editAction.pending ? "Saving…" : "Save"}
                </button>
              </div>
            </form>
          )}

          {inspectorError === undefined ? null : (
            <p role="alert" className="text-caption/caption text-danger">
              {inspectorError}
            </p>
          )}
        </div>
      ) : null}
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
      <Button
        ref={trigger}
        variant="ghost"
        size="sm"
        className="hidden h-9 gap-1.5 border-transparent px-3 font-medium text-text-muted hover:border-hairline hover:bg-text/6 hover:text-text md:inline-flex"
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
              <span className="inline-flex items-center gap-1.5">
                <span aria-hidden className="size-1.5 rounded-pill bg-segment-intro" />
                Intro
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span aria-hidden className="size-1.5 rounded-pill bg-segment-credits" />
                Credits
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span aria-hidden className="size-1.5 rounded-pill border border-segment-credits" />
                Unverified
              </span>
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
