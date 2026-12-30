import { Popover } from "@base-ui/react/popover";
import { MIN_SEGMENT_MS } from "@lar-media/contracts/segments";
import type { MediaSegment, SegmentKind } from "@lar-media/contracts/segments";
import { usePlatform } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import { Checkbox } from "@lar-media/ui/components/checkbox";
import { KeyHint } from "@lar-media/ui/components/key-hint";
import type { KeyHintSpec } from "@lar-media/ui/components/key-hint";
import { PlayerButton } from "@lar-media/ui/components/player-controls";
import type { ScrubberTrim } from "@lar-media/ui/components/player-controls";
import {
  keepsShortcutsProps,
  shortcutOptions,
  unlessYielding,
  useKeyboardFocusReturn,
} from "@lar-media/ui/lib/focus-policy";
import type { LiveValue } from "@lar-media/ui/lib/live-value";
import { cn } from "@lar-media/ui/lib/utils";
import { useHotkey } from "@tanstack/react-hotkeys";
import { CheckIcon, ChevronDownIcon, PlusIcon, ScissorsIcon, XIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { ReactElement, ReactNode, Ref } from "react";

import { useAction } from "@/components/admin/action";
import {
  formatSegmentInput,
  kindPillTone,
  parseSegmentMs,
  planSegmentEdit,
  sameRange,
  segmentDotClass,
  segmentKindLabel,
  segmentOrigin,
  segmentRange,
} from "@/lib/segment-edits";
import type { SegmentDraft, SegmentFile } from "@/lib/segment-edits";

const KINDS: ReadonlyArray<SegmentKind> = ["intro", "recap", "credits", "preview", "commercial"];

const DEFAULT_SPAN_MS = 30_000;

type TrimRange = Parameters<ScrubberTrim["onChange"]>[0];

type SegmentKey = Pick<MediaSegment, "kind" | "startMs" | "endMs">;

type PendingSelect = SegmentKey | "pick";

interface EditorSession {
  readonly snapshot: SegmentFile;
  readonly original: MediaSegment | null;
  readonly draft: SegmentDraft;
  readonly fallbackRange: TrimRange;
  readonly dirty: boolean;
}

export interface PlayerSegmentEditor {
  readonly trigger: ReactElement | null;
  readonly desktopStatus: ReactNode;
  readonly trim: ScrubberTrim | undefined;
  readonly activeSegment: MediaSegment | null;
  readonly desktopBar: ReactNode;
}

const EMPTY_EDITOR: PlayerSegmentEditor = {
  trigger: null,
  desktopStatus: null,
  trim: undefined,
  activeSegment: null,
  desktopBar: null,
};

export const parseDraftMs = (value: string, durationMs: number): number | null => {
  const ms = parseSegmentMs(value);

  return ms !== null && ms >= 0 && ms <= durationMs ? ms : null;
};

export const defaultNewRange = (playheadMs: number, durationMs: number): TrimRange => {
  const maxMs = Math.max(0, Math.round(durationMs));

  if (maxMs <= MIN_SEGMENT_MS) return { startMs: 0, endMs: maxMs };

  const clamped = Math.max(0, Math.min(maxMs, Math.round(playheadMs)));

  return clamped + MIN_SEGMENT_MS > maxMs
    ? { startMs: Math.max(0, maxMs - DEFAULT_SPAN_MS), endMs: maxMs }
    : { startMs: clamped, endMs: Math.min(maxMs, clamped + DEFAULT_SPAN_MS) };
};

export const defaultNewKind = (segments: ReadonlyArray<MediaSegment>): SegmentKind =>
  !segments.some((row) => row.kind === "intro")
    ? "intro"
    : !segments.some((row) => row.kind === "credits")
      ? "credits"
      : "recap";

const distanceToSegment = (segment: MediaSegment, playheadMs: number): number =>
  Math.min(Math.abs(playheadMs - segment.startMs), Math.abs(playheadMs - segment.endMs));

export const pickInitialSegment = (
  segments: ReadonlyArray<MediaSegment>,
  playheadMs: number,
): MediaSegment | null => {
  const containing = segments.find((row) => playheadMs >= row.startMs && playheadMs <= row.endMs);

  if (containing !== undefined) return containing;

  return segments.reduce<MediaSegment | null>(
    (best, row) =>
      best === null || distanceToSegment(row, playheadMs) < distanceToSegment(best, playheadMs)
        ? row
        : best,
    null,
  );
};

export const trimRangeForDraft = (
  draft: SegmentDraft,
  durationMs: number,
  fallback: TrimRange,
): TrimRange => {
  const maxMs = Math.max(0, Math.round(durationMs));

  const startMs = Math.min(
    maxMs,
    Math.max(0, parseDraftMs(draft.start, maxMs) ?? fallback.startMs),
  );

  if (draft.kind === "credits" && draft.final) return { startMs, endMs: maxMs };

  const endMs = Math.min(
    maxMs,
    Math.max(startMs, parseDraftMs(draft.end, maxMs) ?? fallback.endMs),
  );

  return { startMs, endMs };
};

export const applyEdgeMs = (
  edge: "start" | "end",
  rawMs: number,
  current: TrimRange,
  durationMs: number,
): TrimRange => {
  const maxMs = Math.max(0, Math.round(durationMs));
  const ms = Math.max(0, Math.min(maxMs, Math.round(rawMs)));

  return edge === "start"
    ? {
        startMs: ms,
        endMs: ms > current.endMs ? Math.min(maxMs, ms + MIN_SEGMENT_MS) : current.endMs,
      }
    : {
        startMs: ms < current.startMs ? Math.max(0, ms - MIN_SEGMENT_MS) : current.startMs,
        endMs: ms,
      };
};

export const isUnchangedManualEdit = (
  original: MediaSegment | null,
  draft: SegmentDraft,
  durationMs: number,
  snapshotSeed = false,
): boolean => {
  if (original === null || original.source !== "manual" || draft.kind !== original.kind) {
    return false;
  }

  const endMs =
    draft.kind === "credits" && draft.final ? durationMs : parseDraftMs(draft.end, durationMs);

  return (
    parseDraftMs(draft.start, durationMs) === original.startMs &&
    endMs === original.endMs &&
    (original.kind !== "credits" || draft.final === original.final) &&
    (original.kind !== "intro" || draft.seed === snapshotSeed)
  );
};

function buildSession(
  file: SegmentFile,
  original: MediaSegment | null,
  playheadMs: number,
): EditorSession {
  const range =
    original !== null
      ? { startMs: original.startMs, endMs: original.endMs }
      : defaultNewRange(playheadMs, file.durationMs);

  return {
    snapshot: file,
    original,
    draft: {
      kind: original?.kind ?? defaultNewKind(file.segments),
      start: formatSegmentInput(range.startMs),
      end: formatSegmentInput(range.endMs),
      final: original?.kind === "credits" && original.final,
      seed: original?.kind === "intro" && original.source === "manual" && file.seed,
    },
    fallbackRange: range,
    dirty: false,
  };
}

function EdgeField({
  edge,
  value,
  disabled,
  onChange,
  onHere,
}: {
  readonly edge: "start" | "end";
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
  readonly onHere: () => void;
}): ReactElement {
  const start = edge === "start";

  return (
    <div className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-inner bg-text/6 pr-1 pl-2 has-focus-visible:ring-2 has-focus-visible:ring-text">
      <span aria-hidden className="text-caption/caption font-medium text-text-muted">
        {start ? "In" : "Out"}
      </span>
      <input
        type="text"
        inputMode="text"
        aria-label={start ? "Start" : "End"}
        disabled={disabled}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="w-16 bg-transparent font-mono text-label/label text-text tabular-nums outline-none disabled:opacity-disabled"
      />
      <button
        type="button"
        aria-label={`Set ${edge} here`}
        title={`Set ${edge} to current playhead`}
        disabled={disabled}
        onClick={onHere}
        className="cursor-pointer rounded-inner bg-text/12 px-1.5 py-0.5 text-caption/caption font-semibold text-text transition-colors hover:bg-text/20 disabled:opacity-disabled"
      >
        Here
      </button>
    </div>
  );
}

function SegmentMenuPopover({
  snapshot,
  original,
  draft,
  isEpisode,
  disabled,
  container,
  triggerRef,
  onSelect,
  onAdd,
  onDraftChange,
  onRestore,
}: {
  readonly snapshot: SegmentFile;
  readonly original: MediaSegment | null;
  readonly draft: SegmentDraft;
  readonly isEpisode: boolean;
  readonly disabled: boolean;
  readonly container: HTMLElement | undefined;
  readonly triggerRef: Ref<HTMLButtonElement>;
  readonly onSelect: (segment: MediaSegment) => void;
  readonly onAdd: () => void;
  readonly onDraftChange: (next: SegmentDraft) => void;
  readonly onRestore: (row: SegmentFile["suppressed"][number]) => void;
}): ReactElement {
  const [open, setOpen] = useState(false);
  const optionId = useId();
  const focusReturn = useKeyboardFocusReturn();
  const hasAutoNote = original !== null && original.source !== "manual";

  const toggle =
    draft.kind === "credits"
      ? {
          checked: draft.final,
          label: "Final credits run to the end of the file",
          onChange: (final: boolean) => onDraftChange({ ...draft, final }),
        }
      : draft.kind === "intro" && isEpisode
        ? {
            checked: draft.seed,
            label: "Use this intro to find matches in this season",
            onChange: (seed: boolean) => onDraftChange({ ...draft, seed }),
          }
        : null;

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        render={
          <button
            ref={triggerRef}
            type="button"
            title="Switch segment, type, or options"
            disabled={disabled}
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
            {...focusReturn}
            aria-label="Segments"
            className="on-media flex max-h-(--available-height) w-72 flex-col gap-3 overflow-y-auto overscroll-contain rounded-card border border-hairline bg-dark-surface-raised p-3 text-label/label text-text shadow-overlay"
          >
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-caption/caption font-medium tracking-caps text-text-muted uppercase">
                  Segments
                </span>
                <button
                  type="button"
                  disabled={disabled}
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
                    const selected = original !== null && sameRange(row, original);

                    return (
                      <button
                        key={`${row.kind}-${String(row.startMs)}-${String(row.endMs)}`}
                        type="button"
                        aria-pressed={selected}
                        disabled={disabled}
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
                            className={cn(
                              "size-2 shrink-0 rounded-pill",
                              segmentDotClass(row.kind),
                            )}
                          />
                          <span className="truncate">{segmentKindLabel(row)}</span>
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
                      disabled={disabled}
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
                        className={cn("size-1.5 shrink-0 rounded-pill", segmentDotClass(kind))}
                      />
                      {kind}
                    </button>
                  );
                })}
              </div>
            </div>
            {toggle !== null || hasAutoNote ? (
              <div className="flex flex-col gap-2 border-t border-hairline pt-2.5">
                {toggle !== null ? (
                  <label htmlFor={optionId} className="flex cursor-pointer items-center gap-2">
                    <Checkbox
                      id={optionId}
                      disabled={disabled}
                      checked={toggle.checked}
                      onCheckedChange={toggle.onChange}
                    />
                    <span>{toggle.label}</span>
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
            {snapshot.suppressed.length > 0 ? (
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
                      disabled={disabled}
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

export function useSegmentEditor({
  file,
  isEpisode,
  position,
  seekTo,
  open,
  openedByKeyboard = false,
  onOpenChange,
  takeEscape,
  container,
  hint,
}: {
  readonly file: SegmentFile | null;
  readonly isEpisode: boolean;
  readonly position: LiveValue<number>;
  readonly seekTo: (seconds: number) => void;
  readonly open: boolean;
  readonly openedByKeyboard?: boolean | undefined;
  readonly onOpenChange: (open: boolean, byKeyboard?: boolean) => void;
  readonly takeEscape?: ((event: KeyboardEvent) => boolean) | undefined;
  readonly container: HTMLElement | undefined;
  readonly hint?: KeyHintSpec | undefined;
}): PlayerSegmentEditor {
  const platform = usePlatform();
  const edit = useAction(platform.movies.segments.edit, { quiet: true });
  const barRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);

  const preDragRef = useRef<{
    readonly draft: SegmentDraft;
    readonly fallbackRange: TrimRange;
    readonly dirty: boolean;
  } | null>(null);

  const wasActive = useRef(false);
  const returnFocus = useRef(false);

  const [session, setSession] = useState<EditorSession | null>(null);
  const [pendingSelect, setPendingSelect] = useState<PendingSelect | null>(null);
  const [localError, setLocalError] = useState<string | undefined>(undefined);

  const active = open && file !== null && file.canEdit;

  // Bind Escape on the dialog bar itself because TanStack Hotkeys yields window-level Escape
  // while focus sits inside a role="dialog" container.
  useHotkey(
    "Escape",
    unlessYielding((event) => {
      if (event.repeat || takeEscape?.(event) === true) return;

      onOpenChange(false);
    }),
    { ...shortcutOptions, target: barRef, enabled: active },
  );

  useEffect(() => {
    if (!wasActive.current && active) {
      returnFocus.current = openedByKeyboard;

      if (openedByKeyboard) menuTriggerRef.current?.focus();
    } else if (wasActive.current && !active && returnFocus.current) {
      returnFocus.current = false;
      triggerRef.current?.focus();
    }

    wasActive.current = active;
  }, [active, openedByKeyboard]);

  if (!active) {
    if (session !== null) setSession(null);

    if (pendingSelect !== null) setPendingSelect(null);

    if (localError !== undefined) setLocalError(undefined);
  } else if (session === null || session.snapshot.fileId !== file.fileId) {
    const playheadMs = position.get() * 1000;

    setSession(buildSession(file, pickInitialSegment(file.segments, playheadMs), playheadMs));
    setPendingSelect(null);
    setLocalError(undefined);
  } else if (
    !edit.pending &&
    file.revision !== session.snapshot.revision &&
    (!session.dirty || pendingSelect !== null)
  ) {
    const playheadMs = position.get() * 1000;
    const target = pendingSelect === "pick" ? null : (pendingSelect ?? session.original);

    const nextOriginal =
      pendingSelect === null && session.original === null
        ? null
        : ((target !== null ? file.segments.find((row) => sameRange(row, target)) : undefined) ??
          pickInitialSegment(file.segments, playheadMs));

    setSession(buildSession(file, nextOriginal, playheadMs));
    setPendingSelect(null);
    setLocalError(undefined);
  }

  if (file === null || !file.canEdit) return EMPTY_EDITOR;

  const triggerButton = (
    <PlayerButton
      ref={triggerRef}
      aria-label="Edit segments"
      title={hint === undefined ? "Edit segments" : undefined}
      aria-expanded={open}
      active={open}
      onClick={(event) => onOpenChange(!open, !open && event.detail === 0)}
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

  if (!active || session === null) return { ...EMPTY_EDITOR, trigger };

  const { snapshot, original, draft, fallbackRange, dirty } = session;
  const busy = edit.pending;
  const stale = !busy && file.revision !== snapshot.revision && pendingSelect === null;
  const locked = busy || stale;
  const plan = planSegmentEdit(snapshot, { action: "save", draft, original });
  const trimRange = trimRangeForDraft(draft, snapshot.durationMs, fallbackRange);

  const updateDraft = (next: SegmentDraft, nextFallback?: TrimRange): void => {
    if (busy) return;
    setLocalError(undefined);
    edit.reset();
    setPendingSelect(null);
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

  const resetTo = (nextOriginal: MediaSegment | null, source = file): void => {
    setLocalError(undefined);
    edit.reset();
    setPendingSelect(null);
    setSession(buildSession(source, nextOriginal, position.get() * 1000));
  };

  const setEdgeHere = (edge: "start" | "end"): void => {
    if (busy) return;

    const nextRange = applyEdgeMs(edge, position.get() * 1000, trimRange, snapshot.durationMs);

    updateDraft(
      {
        ...draft,
        start: formatSegmentInput(nextRange.startMs),
        end: formatSegmentInput(nextRange.endMs),
      },
      nextRange,
    );
  };

  const submitEdit = async (
    payload: Parameters<typeof edit.run>[0],
    select: PendingSelect,
  ): Promise<void> => {
    setLocalError(undefined);
    setPendingSelect(select);

    if ((await edit.run(payload)) === undefined) setPendingSelect(null);
  };

  const saveSegment = (): void => {
    if (locked || "error" in plan) return;

    if (
      original !== null &&
      isUnchangedManualEdit(original, draft, snapshot.durationMs, snapshot.seed)
    ) {
      resetTo(original, snapshot);

      return;
    }

    const startMs = parseDraftMs(draft.start, snapshot.durationMs);

    const endMs =
      draft.kind === "credits" && draft.final
        ? snapshot.durationMs
        : parseDraftMs(draft.end, snapshot.durationMs);

    void submitEdit(
      { fileId: snapshot.fileId, revision: snapshot.revision, ...plan.changes },
      startMs !== null && endMs !== null ? { kind: draft.kind, startMs, endMs } : "pick",
    );
  };

  const runDirectAction = (
    action:
      | { readonly action: "remove"; readonly original: MediaSegment }
      | { readonly action: "restore"; readonly original: SegmentFile["suppressed"][number] },
  ): void => {
    if (locked) return;

    const directPlan = planSegmentEdit(snapshot, action);

    if ("error" in directPlan) {
      setLocalError(directPlan.error);

      return;
    }

    void submitEdit(
      { fileId: snapshot.fileId, revision: snapshot.revision, ...directPlan.changes },
      "pick",
    );
  };

  const trim: ScrubberTrim = {
    startMs: trimRange.startMs,
    endMs: trimRange.endMs,
    kind: draft.kind,
    minMs: MIN_SEGMENT_MS,
    onDragStart: () => {
      if (locked) return;
      preDragRef.current = { draft, fallbackRange, dirty };
    },
    onChange: (next) => {
      if (locked) return;
      updateDraft(
        {
          ...draft,
          start: formatSegmentInput(next.startMs),
          end: formatSegmentInput(next.endMs),
          final: draft.kind === "credits" && draft.final && next.endMs >= trimRange.endMs,
        },
        next,
      );
    },
    onCommit: (range, edge) => {
      preDragRef.current = null;

      if (locked) return;
      seekTo((edge === "start" ? range.startMs : range.endMs) / 1000);
    },
    onCancel: () => {
      const prior = preDragRef.current;

      preDragRef.current = null;

      if (prior === null) return;
      setLocalError(undefined);
      edit.reset();
      setSession((current) =>
        current === null
          ? null
          : {
              ...current,
              draft: prior.draft,
              fallbackRange: prior.fallbackRange,
              dirty: prior.dirty,
            },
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

  const desktopStatus = (
    <span className="hidden items-center gap-1.5 rounded-pill bg-text/10 px-2.5 py-1 text-caption/caption font-medium text-text/90 backdrop-blur-sm md:inline-flex">
      <ScissorsIcon className="size-3.5 text-text-muted" strokeWidth={1.75} aria-hidden />
      <span>Editing segments · drag handles or click Here</span>
    </span>
  );

  const desktopBar = (
    <div
      ref={barRef}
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
              onClick={() => {
                const matched =
                  original === null
                    ? null
                    : (file.segments.find((row) => sameRange(row, original)) ?? null);

                resetTo(matched ?? pickInitialSegment(file.segments, position.get() * 1000));
              }}
              className="cursor-pointer rounded-inner bg-text/12 px-2 py-0.5 text-caption/caption font-semibold text-text hover:bg-text/18"
            >
              Reload
            </button>
          ) : null}
        </div>
      ) : null}
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          saveSegment();
        }}
        className="pointer-events-auto inline-flex max-w-full flex-nowrap items-center gap-2 overflow-x-auto rounded-card border border-text/15 bg-dark-surface/90 px-2.5 py-1.5 text-text shadow-overlay backdrop-blur-md scrollbar-none"
      >
        <div className="inline-flex shrink-0 items-center gap-1">
          <SegmentMenuPopover
            snapshot={snapshot}
            original={original}
            draft={draft}
            isEpisode={isEpisode}
            disabled={locked}
            container={container}
            triggerRef={menuTriggerRef}
            onSelect={(segment) => {
              resetTo(segment);
              seekTo(segment.startMs / 1000);
            }}
            onAdd={() => resetTo(null)}
            onDraftChange={(next) => updateDraft(next)}
            onRestore={(row) => runDirectAction({ action: "restore", original: row })}
          />
          <button
            type="button"
            aria-label="Add segment"
            title="Add segment"
            disabled={locked}
            onClick={() => resetTo(null)}
            className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-inner text-text-muted transition-colors hover:bg-text/10 hover:text-text disabled:opacity-disabled"
          >
            <PlusIcon className="size-3.5" strokeWidth={2} aria-hidden />
          </button>
        </div>
        <span aria-hidden className="h-4 w-px shrink-0 bg-text/12" />
        <EdgeField
          edge="start"
          value={draft.start}
          disabled={locked}
          onChange={(start) => updateDraft({ ...draft, start })}
          onHere={() => setEdgeHere("start")}
        />
        {draft.kind === "credits" && draft.final ? (
          <span className="inline-flex h-7 shrink-0 items-center rounded-inner bg-text/6 px-2 text-caption/caption font-medium text-text-muted">
            To end
          </span>
        ) : (
          <EdgeField
            edge="end"
            value={draft.end}
            disabled={locked}
            onChange={(end) => updateDraft({ ...draft, end })}
            onHere={() => setEdgeHere("end")}
          />
        )}
        <span aria-hidden className="h-4 w-px shrink-0 bg-text/12" />
        {original !== null ? (
          <button
            type="button"
            disabled={locked}
            onClick={() => runDirectAction({ action: "remove", original })}
            className="inline-flex h-7 shrink-0 cursor-pointer items-center rounded-inner px-2 text-caption/caption font-medium text-text-muted transition-colors hover:bg-text/10 hover:text-text disabled:opacity-disabled"
          >
            {original.source === "manual" ? "Remove" : "Hide"}
          </button>
        ) : null}
        <button
          type="submit"
          aria-label="Save segment"
          disabled={locked || "error" in plan}
          className="inline-flex h-7 shrink-0 cursor-pointer items-center justify-center rounded-pill bg-dark-text px-3 text-caption/caption font-semibold text-dark-bg transition-opacity hover:opacity-90 disabled:cursor-default disabled:opacity-disabled"
        >
          Save
        </button>
        <button
          type="button"
          aria-label="Close segment editor"
          title="Close segment editor"
          onClick={() => onOpenChange(false)}
          className="flex size-6.5 shrink-0 cursor-pointer items-center justify-center rounded-pill text-text-muted transition-colors hover:bg-text/12 hover:text-text"
        >
          <XIcon className="size-3.5" strokeWidth={2} aria-hidden />
        </button>
      </form>
    </div>
  );

  return { trigger, desktopStatus, trim, activeSegment: original, desktopBar };
}
