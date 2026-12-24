import { Popover } from "@base-ui/react/popover";
import type { MediaSegment, SegmentKind } from "@lar-media/contracts/segments";
import { usePlatform } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import { Checkbox } from "@lar-media/ui/components/checkbox";
import { KeyHint } from "@lar-media/ui/components/key-hint";
import type { KeyHintSpec } from "@lar-media/ui/components/key-hint";
import { PlayerButton } from "@lar-media/ui/components/player-controls";
import type { ScrubberTrim } from "@lar-media/ui/components/player-controls";
import { keepsShortcutsProps } from "@lar-media/ui/lib/focus-policy";
import type { LiveValue } from "@lar-media/ui/lib/live-value";
import { cn } from "@lar-media/ui/lib/utils";
import { CheckIcon, ChevronDownIcon, PlusIcon, ScissorsIcon, XIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent, MouseEvent, ReactElement, ReactNode } from "react";

import { useAction } from "@/components/admin/action";
import {
  formatSegmentInput,
  parseSegmentMs,
  planSegmentEdit,
  segmentOrigin,
  segmentRange,
} from "@/lib/segment-edits";
import type { SegmentDraft, SegmentFile } from "@/lib/segment-edits";

const KINDS: ReadonlyArray<SegmentKind> = ["intro", "recap", "credits", "preview", "commercial"];

const DEFAULT_SPAN_MS = 30_000;

const MIN_SPAN_MS = 2_000;

interface TrimRange {
  readonly startMs: number;
  readonly endMs: number;
}

interface SegmentKey {
  readonly kind: SegmentKind;
  readonly startMs: number;
  readonly endMs: number;
}

interface EditorSession {
  readonly fileId: SegmentFile["fileId"];
  readonly snapshot: SegmentFile;
  readonly original: MediaSegment | null;
  readonly draft: SegmentDraft;
  readonly fallbackRange: TrimRange;
  readonly dirty: boolean;
}

interface PendingSubmission {
  readonly revision: number;
  readonly select: SegmentKey | null;
}

/** Parse a timecode (`mm:ss`, `h:mm:ss`) or decimal seconds input within `[0, durationMs]`, or null. */
export const parseDraftMs = (value: string, durationMs: number): number | null => {
  const ms = parseSegmentMs(value);

  return ms !== null && ms >= 0 && ms <= durationMs ? ms : null;
};

/** Build a sensible initial range around the current playhead for a new segment. */
export const defaultNewRange = (playheadMs: number, durationMs: number): TrimRange => {
  const maxMs = Math.max(0, Math.round(durationMs));

  if (maxMs <= MIN_SPAN_MS) return { startMs: 0, endMs: maxMs };

  const clamped = Math.max(0, Math.min(maxMs, Math.round(playheadMs)));

  if (clamped + MIN_SPAN_MS > maxMs) {
    return { startMs: Math.max(0, maxMs - DEFAULT_SPAN_MS), endMs: maxMs };
  }

  return { startMs: clamped, endMs: Math.min(maxMs, clamped + DEFAULT_SPAN_MS) };
};

/** Pick a default kind for a new segment that avoids colliding with an existing intro. */
export const defaultNewKind = (segments: ReadonlyArray<MediaSegment>): SegmentKind => {
  if (!segments.some((row) => row.kind === "intro")) return "intro";

  if (!segments.some((row) => row.kind === "credits")) return "credits";

  return "recap";
};

/** Choose the segment containing or nearest to `playheadMs`, or null when the file has none. */
export const pickInitialSegment = (
  segments: ReadonlyArray<MediaSegment>,
  playheadMs: number,
): MediaSegment | null => {
  if (segments.length === 0) return null;

  const containing = segments.find((row) => playheadMs >= row.startMs && playheadMs <= row.endMs);

  if (containing !== undefined) return containing;

  let nearest = segments[0];

  if (nearest === undefined) return null;

  let bestDistance = Math.min(
    Math.abs(playheadMs - nearest.startMs),
    Math.abs(playheadMs - nearest.endMs),
  );

  for (const row of segments.slice(1)) {
    const distance = Math.min(Math.abs(playheadMs - row.startMs), Math.abs(playheadMs - row.endMs));

    if (distance < bestDistance) {
      nearest = row;
      bestDistance = distance;
    }
  }

  return nearest;
};

const sameSegment = (left: SegmentKey, right: SegmentKey): boolean =>
  left.kind === right.kind && left.startMs === right.startMs && left.endMs === right.endMs;

const draftFromSegment = (segment: MediaSegment, seed: boolean): SegmentDraft => ({
  kind: segment.kind,
  start: formatSegmentInput(segment.startMs),
  end: formatSegmentInput(segment.endMs),
  final: segment.kind === "credits" && segment.final,
  seed: segment.kind === "intro" && segment.source === "manual" && seed,
});

const draftForNew = (file: SegmentFile, playheadMs: number) => {
  const range = defaultNewRange(playheadMs, file.durationMs);

  const draft: SegmentDraft = {
    kind: defaultNewKind(file.segments),
    start: formatSegmentInput(range.startMs),
    end: formatSegmentInput(range.endMs),
    final: false,
    seed: false,
  };

  return { range, draft };
};

/** Resolve live scrubber trim bounds from the current draft text and fallback range. */
export const trimRangeForDraft = (
  draft: SegmentDraft,
  durationMs: number,
  fallback: TrimRange,
): TrimRange => {
  const maxMs = Math.max(0, Math.round(durationMs));
  const parsedStart = parseDraftMs(draft.start, maxMs);
  const startMs = Math.min(maxMs, Math.max(0, parsedStart ?? fallback.startMs));

  if (draft.kind === "credits" && draft.final) return { startMs, endMs: maxMs };

  const parsedEnd = parseDraftMs(draft.end, maxMs);
  const rawEnd = parsedEnd ?? fallback.endMs;
  const endMs = Math.min(maxMs, Math.max(startMs, rawEnd));

  return { startMs, endMs };
};

const kindDotColor = (kind: SegmentKind): string => {
  if (kind === "intro") return "bg-segment-intro";

  if (kind === "credits") return "bg-segment-credits";

  return "bg-text/60";
};

const kindPillTone = (kind: SegmentKind): string => {
  if (kind === "intro") return "bg-segment-intro/18 text-segment-intro hover:bg-segment-intro/25";

  if (kind === "credits") {
    return "bg-segment-credits/18 text-segment-credits hover:bg-segment-credits/25";
  }

  return "bg-text/12 text-text hover:bg-text/18";
};

const segmentTitle = (segment: MediaSegment): string =>
  segment.kind === "credits" && segment.final ? "Final credits" : segment.kind;

function buildSession(
  file: SegmentFile,
  original: MediaSegment | null,
  playheadMs: number,
): EditorSession {
  if (original !== null) {
    return {
      fileId: file.fileId,
      snapshot: file,
      original,
      draft: draftFromSegment(original, file.seed),
      fallbackRange: { startMs: original.startMs, endMs: original.endMs },
      dirty: false,
    };
  }

  const created = draftForNew(file, playheadMs);

  return {
    fileId: file.fileId,
    snapshot: file,
    original: null,
    draft: created.draft,
    fallbackRange: created.range,
    dirty: false,
  };
}

function SegmentMenuPopover({
  snapshot,
  original,
  draft,
  isEpisode,
  pending,
  container,
  onSelect,
  onAdd,
  onDraftChange,
  onRestore,
}: {
  readonly snapshot: SegmentFile;
  readonly original: MediaSegment | null;
  readonly draft: SegmentDraft;
  readonly isEpisode: boolean;
  readonly pending: boolean;
  readonly container: HTMLElement | undefined;
  readonly onSelect: (segment: MediaSegment) => void;
  readonly onAdd: () => void;
  readonly onDraftChange: (next: SegmentDraft) => void;
  readonly onRestore: (row: SegmentFile["suppressed"][number]) => void;
}): ReactElement {
  const [open, setOpen] = useState(false);
  const optionId = useId();
  const hasFinal = draft.kind === "credits";
  const hasSeed = draft.kind === "intro" && isEpisode;
  const hasAutoNote = original !== null && original.source !== "manual";
  const hasSuppressed = snapshot.suppressed.length > 0;

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        render={
          <button
            type="button"
            title="Switch segment, type, or options"
            disabled={pending}
            className={cn(
              "inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-inner px-2 text-caption/caption font-semibold whitespace-nowrap capitalize transition-colors disabled:opacity-disabled",
              kindPillTone(draft.kind),
            )}
          >
            <span>{draft.kind}</span>
            <ChevronDownIcon className="size-3.5 opacity-80" strokeWidth={2} aria-hidden />
          </button>
        }
      />
      <Popover.Portal container={container}>
        <Popover.Positioner
          side="top"
          align="start"
          sideOffset={10}
          collisionPadding={12}
          className="z-50"
        >
          <Popover.Popup
            {...keepsShortcutsProps}
            aria-label="Segments"
            className="on-media flex w-72 flex-col gap-3 rounded-card border border-hairline bg-dark-surface-raised p-3 text-label/label text-text shadow-overlay"
          >
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-caption/caption font-medium tracking-caps text-text-muted uppercase">
                  Segments
                </span>
                <button
                  type="button"
                  disabled={pending}
                  onClick={() => {
                    onAdd();
                    setOpen(false);
                  }}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-inner px-1.5 py-0.5 text-caption/caption font-medium text-text-muted transition-colors hover:bg-text/10 hover:text-text disabled:opacity-disabled"
                >
                  <PlusIcon className="size-3" strokeWidth={2} aria-hidden />
                  New marker
                </button>
              </div>
              {snapshot.segments.length === 0 ? (
                <p className="text-caption/caption text-text-muted">No saved segments yet.</p>
              ) : (
                <div className="flex flex-col gap-0.5">
                  {snapshot.segments.map((row) => {
                    const selected = original !== null && sameSegment(row, original);

                    return (
                      <button
                        key={`${row.kind}-${String(row.startMs)}-${String(row.endMs)}`}
                        type="button"
                        aria-pressed={selected}
                        disabled={pending}
                        onClick={() => {
                          onSelect(row);
                          setOpen(false);
                        }}
                        className={cn(
                          "flex w-full cursor-pointer items-center justify-between gap-2 rounded-inner px-2 py-1.5 text-left text-caption/caption transition-colors disabled:opacity-disabled",
                          selected
                            ? "bg-text/12 font-semibold text-text"
                            : "text-text-muted hover:bg-text/8 hover:text-text",
                        )}
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span
                            aria-hidden
                            className={cn("size-2 shrink-0 rounded-pill", kindDotColor(row.kind))}
                          />
                          <span className="truncate capitalize">{segmentTitle(row)}</span>
                        </span>
                        <span className="flex shrink-0 items-center gap-1.5 font-mono text-micro/caption text-text-muted tabular-nums">
                          {segmentRange(row)}
                          {selected ? (
                            <CheckIcon className="size-3.5 text-text" strokeWidth={2} aria-hidden />
                          ) : null}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
            <div className="flex flex-col gap-1.5 border-t border-hairline pt-2.5">
              <span className="text-caption/caption font-medium tracking-caps text-text-muted uppercase">
                Type
              </span>
              <div className="flex flex-wrap gap-1">
                {KINDS.map((kind) => {
                  const selected = draft.kind === kind;

                  return (
                    <button
                      key={kind}
                      type="button"
                      aria-pressed={selected}
                      disabled={pending}
                      onClick={() =>
                        onDraftChange({
                          ...draft,
                          kind,
                          final: kind === "credits" ? draft.final : false,
                          seed: kind === "intro" ? draft.seed : false,
                        })
                      }
                      className={cn(
                        "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-inner border px-2 text-caption/caption font-medium capitalize transition-colors disabled:opacity-disabled",
                        selected
                          ? cn("border-text/15 font-semibold", kindPillTone(kind))
                          : "border-transparent bg-text/6 text-text-muted hover:bg-text/10 hover:text-text",
                      )}
                    >
                      <span
                        aria-hidden
                        className={cn("size-1.5 shrink-0 rounded-pill", kindDotColor(kind))}
                      />
                      {kind}
                    </button>
                  );
                })}
              </div>
            </div>
            {hasFinal || hasSeed || hasAutoNote ? (
              <div className="flex flex-col gap-2 border-t border-hairline pt-2.5">
                {hasFinal ? (
                  <label htmlFor={optionId} className="flex cursor-pointer items-center gap-2">
                    <Checkbox
                      id={optionId}
                      checked={draft.final}
                      onCheckedChange={(final) => onDraftChange({ ...draft, final })}
                    />
                    <span>Final credits run to the end of the file</span>
                  </label>
                ) : null}
                {hasSeed ? (
                  <label htmlFor={optionId} className="flex cursor-pointer items-center gap-2">
                    <Checkbox
                      id={optionId}
                      checked={draft.seed}
                      onCheckedChange={(seed) => onDraftChange({ ...draft, seed })}
                    />
                    <span>Use this intro to find matches in this season</span>
                  </label>
                ) : null}
                {hasAutoNote ? (
                  <div className="flex flex-col gap-1 text-caption/caption text-text-muted">
                    <span className="font-medium text-text capitalize">
                      {segmentOrigin(original, snapshot.seed)}
                    </span>
                    <p>Saving hides the original detection on future scans.</p>
                  </div>
                ) : null}
              </div>
            ) : null}
            {hasSuppressed ? (
              <div className="flex flex-col gap-2 border-t border-hairline pt-2.5">
                <p className="text-caption/caption font-medium tracking-caps text-text-muted uppercase">
                  Hidden detections
                </p>
                {snapshot.suppressed.map((row) => (
                  <div
                    key={row.kind + segmentRange(row)}
                    className="flex items-center justify-between gap-2 text-caption/caption"
                  >
                    <span className="min-w-0 truncate capitalize tabular-nums">
                      {row.kind} · {segmentRange(row)}
                    </span>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={pending}
                      onClick={() => onRestore(row)}
                    >
                      Allow again
                    </Button>
                  </div>
                ))}
              </div>
            ) : null}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** Desktop in-player segment editor: on-scrubber trim handles and floating glass pill. */
export interface PlayerSegmentEditor {
  /** Top-bar trigger button (`PlayerButton`), or null when unavailable. */
  readonly trigger: ReactElement | null;
  /** Quiet frosted status chip shown in the desktop top-right header while editing. */
  readonly desktopStatus: ReactNode;
  /** Live trim handles drawn on `Scrubber` while editing; undefined when closed. */
  readonly trim: ScrubberTrim | undefined;
  /** The existing segment currently being edited, so the scrubber can avoid drawing a duplicate bar behind it. */
  readonly activeSegment: MediaSegment | null;
  /** Single-row desktop frosted glass pill positioned directly above the scrubber. */
  readonly desktopBar: ReactNode;
}

/**
 * Own the state and UI for desktop in-player segment editing: dragging the white handles on
 * `Scrubber` updates the draft live, and typing or clicking `Here` moves the scrubber handles
 * immediately.
 */
export function useSegmentEditor({
  file,
  isEpisode,
  position,
  open,
  onOpenChange,
  container,
  hint,
}: {
  readonly file: SegmentFile | null;
  readonly isEpisode: boolean;
  readonly position: LiveValue<number>;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly container: HTMLElement | undefined;
  readonly hint?: KeyHintSpec | undefined;
}): PlayerSegmentEditor {
  const platform = usePlatform();
  const edit = useAction(platform.movies.segments.edit, { quiet: true });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const openedByKeyboard = useRef(false);
  const wasOpen = useRef(open);

  const [session, setSession] = useState<EditorSession | null>(null);
  const [submitting, setSubmitting] = useState<PendingSubmission | null>(null);
  const [localError, setLocalError] = useState<string | undefined>(undefined);

  const active = open && file !== null;

  useEffect(() => {
    if (wasOpen.current && !open && openedByKeyboard.current) {
      openedByKeyboard.current = false;
      triggerRef.current?.focus();
    }

    wasOpen.current = open;
  }, [open]);

  if (!active) {
    if (session !== null) setSession(null);

    if (submitting !== null) setSubmitting(null);

    if (localError !== undefined) setLocalError(undefined);
  } else if (session === null || session.fileId !== file.fileId) {
    const initial = pickInitialSegment(file.segments, position.get() * 1000);

    setSession(buildSession(file, initial, position.get() * 1000));
    setSubmitting(null);
    setLocalError(undefined);
  } else if (
    file.revision !== session.snapshot.revision &&
    (submitting !== null || !session.dirty)
  ) {
    const submittedTarget = submitting?.select ?? null;
    const currentOriginal = session.original;

    const nextOriginal =
      submittedTarget !== null
        ? (file.segments.find((row) => sameSegment(row, submittedTarget)) ??
          pickInitialSegment(file.segments, position.get() * 1000))
        : currentOriginal !== null
          ? (file.segments.find((row) => sameSegment(row, currentOriginal)) ??
            pickInitialSegment(file.segments, position.get() * 1000))
          : submitting !== null
            ? pickInitialSegment(file.segments, position.get() * 1000)
            : null;

    setSession(buildSession(file, nextOriginal, position.get() * 1000));
    setSubmitting(null);
    setLocalError(undefined);
  }

  if (file === null || !file.canEdit) {
    return {
      trigger: null,
      desktopStatus: null,
      trim: undefined,
      activeSegment: null,
      desktopBar: null,
    };
  }

  const toggleOpen = (event: MouseEvent<HTMLButtonElement>): void => {
    if (!open) openedByKeyboard.current = event.detail === 0;
    onOpenChange(!open);
  };

  const closeEditor = (): void => {
    onOpenChange(false);
  };

  const triggerButton = (
    <PlayerButton
      ref={triggerRef}
      aria-label="Edit segments"
      title={hint === undefined ? "Edit segments" : undefined}
      aria-expanded={open}
      active={open}
      onClick={toggleOpen}
    >
      <ScissorsIcon strokeWidth={1.75} aria-hidden />
    </PlayerButton>
  );

  const trigger =
    hint === undefined ? (
      triggerButton
    ) : (
      <KeyHint {...hint} container={container} disabled={open}>
        {triggerButton}
      </KeyHint>
    );

  if (!active || session === null) {
    return {
      trigger,
      desktopStatus: null,
      trim: undefined,
      activeSegment: null,
      desktopBar: null,
    };
  }

  const { snapshot, original, draft, fallbackRange, dirty } = session;
  const stale = file.revision !== snapshot.revision && submitting === null;
  const plan = planSegmentEdit(snapshot, { action: "save", draft, original });
  const trimRange = trimRangeForDraft(draft, file.durationMs, fallbackRange);
  const busy = edit.pending || submitting !== null;

  const updateDraft = (next: SegmentDraft, nextFallback?: TrimRange): void => {
    setLocalError(undefined);
    edit.reset();
    setSession((current) =>
      current === null
        ? null
        : {
            ...current,
            draft: next,
            fallbackRange: nextFallback ?? current.fallbackRange,
            dirty: true,
          },
    );
  };

  const selectSegment = (segment: MediaSegment): void => {
    setLocalError(undefined);
    edit.reset();
    setSession(buildSession(file, segment, position.get() * 1000));
  };

  const startNewSegment = (): void => {
    setLocalError(undefined);
    edit.reset();
    setSession(buildSession(file, null, position.get() * 1000));
  };

  const reloadFromFile = (): void => {
    setLocalError(undefined);
    edit.reset();

    const matched =
      original === null ? null : (file.segments.find((row) => sameSegment(row, original)) ?? null);

    setSession(
      buildSession(
        file,
        matched ?? pickInitialSegment(file.segments, position.get() * 1000),
        position.get() * 1000,
      ),
    );
  };

  const setEdgeHere = (edge: "start" | "end"): void => {
    const ms = Math.max(0, Math.min(file.durationMs, Math.round(position.get() * 1000)));

    const nextRange: TrimRange =
      edge === "start"
        ? { startMs: ms, endMs: Math.max(ms, trimRange.endMs) }
        : { startMs: Math.min(trimRange.startMs, ms), endMs: ms };

    const nextFinal =
      edge === "end" && draft.kind === "credits" && draft.final && ms < file.durationMs
        ? false
        : draft.final;

    updateDraft({ ...draft, [edge]: formatSegmentInput(ms), final: nextFinal }, nextRange);
  };

  const submitEdit = async (
    payload: Parameters<typeof edit.run>[0],
    pending: PendingSubmission,
  ): Promise<void> => {
    setLocalError(undefined);
    setSubmitting(pending);

    const result = await edit.run(payload);

    if (result === undefined) setSubmitting(null);
  };

  const saveSegment = (): void => {
    if (stale || busy || "error" in plan) return;

    const startMs = parseDraftMs(draft.start, file.durationMs);

    const endMs =
      draft.kind === "credits" && draft.final
        ? file.durationMs
        : parseDraftMs(draft.end, file.durationMs);

    const select: SegmentKey | null =
      startMs !== null && endMs !== null ? { kind: draft.kind, startMs, endMs } : null;

    void submitEdit(
      { fileId: file.fileId, revision: snapshot.revision, ...plan.changes },
      { revision: snapshot.revision, select },
    );
  };

  const handleSave = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    saveSegment();
  };

  const runDirectAction = (
    action:
      | { readonly action: "remove"; readonly original: MediaSegment }
      | { readonly action: "restore"; readonly original: SegmentFile["suppressed"][number] },
  ): void => {
    if (busy) return;

    const directPlan = planSegmentEdit(file, action);

    if ("error" in directPlan) {
      setLocalError(directPlan.error);

      return;
    }

    void submitEdit(
      { fileId: file.fileId, revision: file.revision, ...directPlan.changes },
      { revision: file.revision, select: null },
    );
  };

  const trim: ScrubberTrim = {
    startMs: trimRange.startMs,
    endMs: trimRange.endMs,
    kind: draft.kind,
    onChange: (next) => {
      updateDraft(
        {
          ...draft,
          start: formatSegmentInput(next.startMs),
          end: formatSegmentInput(next.endMs),
          final: draft.kind === "credits" && draft.final && next.endMs >= file.durationMs,
        },
        next,
      );
    },
  };

  const alertMessage = stale
    ? "Segments changed. Reload to continue."
    : (localError ??
      edit.error ??
      ("error" in plan && (dirty || draft.end !== "" || (draft.kind === "credits" && draft.final))
        ? plan.error
        : null));

  const saveDisabled = busy || stale || "error" in plan;

  const desktopStatus = (
    <span className="hidden items-center gap-1.5 rounded-pill bg-text/10 px-2.5 py-1 text-caption/caption font-medium text-text/90 backdrop-blur-sm md:inline-flex">
      <ScissorsIcon className="size-3.5 text-text-muted" strokeWidth={1.75} aria-hidden />
      <span>Editing segments · drag handles or click Here</span>
    </span>
  );

  const desktopBar = (
    <div
      {...keepsShortcutsProps}
      role="dialog"
      aria-label="Edit segments"
      className="on-media pointer-events-none absolute bottom-28 left-1/2 z-30 flex max-w-[calc(100%-var(--spacing-8))] -translate-x-1/2 flex-col items-center gap-2"
    >
      {alertMessage !== null ? (
        <div
          role="alert"
          className="pointer-events-auto flex max-w-full items-center gap-2 rounded-control border border-danger/30 bg-dark-surface/95 px-3 py-1.5 text-caption/caption font-medium text-danger shadow-overlay backdrop-blur-md"
        >
          <span>{alertMessage}</span>
          {stale ? (
            <button
              type="button"
              onClick={reloadFromFile}
              className="cursor-pointer rounded-inner bg-text/12 px-2 py-0.5 text-caption/caption font-semibold text-text hover:bg-text/18"
            >
              Reload
            </button>
          ) : null}
        </div>
      ) : null}
      <form
        noValidate
        onSubmit={handleSave}
        className="pointer-events-auto inline-flex max-w-full flex-nowrap items-center gap-2 overflow-x-auto rounded-card border border-text/15 bg-dark-surface/90 px-2.5 py-1.5 text-text shadow-overlay backdrop-blur-md scrollbar-none"
      >
        <div className="inline-flex shrink-0 items-center gap-1">
          <SegmentMenuPopover
            snapshot={snapshot}
            original={original}
            draft={draft}
            isEpisode={isEpisode}
            pending={busy}
            container={container}
            onSelect={selectSegment}
            onAdd={startNewSegment}
            onDraftChange={(next) => updateDraft(next)}
            onRestore={(row) => runDirectAction({ action: "restore", original: row })}
          />
          <button
            type="button"
            aria-label="Add segment"
            title="Add segment"
            disabled={busy}
            onClick={startNewSegment}
            className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-inner text-text-muted transition-colors hover:bg-text/10 hover:text-text disabled:opacity-disabled"
          >
            <PlusIcon className="size-3.5" strokeWidth={2} aria-hidden />
          </button>
        </div>
        <span aria-hidden className="h-4 w-px shrink-0 bg-text/12" />
        <div className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-inner bg-text/6 pr-1 pl-2 has-focus-visible:ring-2 has-focus-visible:ring-text">
          <span aria-hidden className="text-caption/caption font-medium text-text-muted">
            In
          </span>
          <input
            type="text"
            inputMode="decimal"
            aria-label="Start (seconds)"
            value={draft.start}
            onChange={(event) => updateDraft({ ...draft, start: event.target.value })}
            className="w-16 bg-transparent font-mono text-label/label text-text tabular-nums outline-none"
          />
          <button
            type="button"
            aria-label="Set start here"
            title="Set start to current playhead"
            onClick={() => setEdgeHere("start")}
            className="cursor-pointer rounded-inner bg-text/12 px-1.5 py-0.5 text-caption/caption font-semibold text-text transition-colors hover:bg-text/20"
          >
            Here
          </button>
        </div>
        {draft.kind === "credits" && draft.final ? (
          <span className="inline-flex h-7 shrink-0 items-center rounded-inner bg-text/6 px-2 text-caption/caption font-medium text-text-muted">
            To end
          </span>
        ) : (
          <div className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-inner bg-text/6 pr-1 pl-2 has-focus-visible:ring-2 has-focus-visible:ring-text">
            <span aria-hidden className="text-caption/caption font-medium text-text-muted">
              Out
            </span>
            <input
              type="text"
              inputMode="decimal"
              aria-label="End (seconds)"
              value={draft.end}
              onChange={(event) => updateDraft({ ...draft, end: event.target.value })}
              className="w-16 bg-transparent font-mono text-label/label text-text tabular-nums outline-none"
            />
            <button
              type="button"
              aria-label="Set end here"
              title="Set end to current playhead"
              onClick={() => setEdgeHere("end")}
              className="cursor-pointer rounded-inner bg-text/12 px-1.5 py-0.5 text-caption/caption font-semibold text-text transition-colors hover:bg-text/20"
            >
              Here
            </button>
          </div>
        )}
        <span aria-hidden className="h-4 w-px shrink-0 bg-text/12" />
        {original !== null ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => runDirectAction({ action: "remove", original })}
            className="inline-flex h-7 shrink-0 cursor-pointer items-center rounded-inner px-2 text-caption/caption font-medium text-text-muted transition-colors hover:bg-text/10 hover:text-text disabled:opacity-disabled"
          >
            {original.source === "manual" ? "Remove" : "Hide"}
          </button>
        ) : null}
        <button
          type="submit"
          aria-label="Save segment"
          disabled={saveDisabled}
          className="inline-flex h-7 shrink-0 cursor-pointer items-center justify-center rounded-pill bg-dark-text px-3 text-caption/caption font-semibold text-dark-bg transition-opacity hover:opacity-90 disabled:cursor-default disabled:opacity-disabled"
        >
          Save
        </button>
        <button
          type="button"
          aria-label="Close segment editor"
          title="Close segment editor"
          onClick={closeEditor}
          className="flex size-6.5 shrink-0 cursor-pointer items-center justify-center rounded-pill text-text-muted transition-colors hover:bg-text/12 hover:text-text"
        >
          <XIcon className="size-3.5" strokeWidth={2} aria-hidden />
        </button>
      </form>
    </div>
  );

  return {
    trigger,
    desktopStatus,
    trim,
    activeSegment: original,
    desktopBar,
  };
}
