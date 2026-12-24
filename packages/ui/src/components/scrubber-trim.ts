import { formatTimecode } from "@lar-media/ui/lib/timecode";
import type { KeyboardEvent, MouseEvent, PointerEvent, RefObject } from "react";

/** Default minimum allowed duration between segment trim handles, in milliseconds. */
export const TRIM_MIN_GAP_MS = 2_001;

const TRIM_KEY_STEP_MS = 500;

const TRIM_KEY_FINE_STEP_MS = 100;

const TRIM_KEY_PAGE_STEP_MS = 5_000;

/** A segment range in milliseconds. */
export interface TrimRange {
  readonly startMs: number;
  readonly endMs: number;
}

/** Which edge of a trimmed segment a handle controls. */
export type TrimEdge = "start" | "end";

/** Interactive trim handles drawn on `Scrubber` to adjust a segment's start and end. */
export interface ScrubberTrim {
  readonly startMs: number;
  readonly endMs: number;
  readonly kind: string;
  /** Minimum allowed gap between start and end in milliseconds; defaults to {@link TRIM_MIN_GAP_MS}. */
  readonly minMs?: number | undefined;
  /** Called when a pointer drag begins on either handle. */
  readonly onDragStart?: (() => void) | undefined;
  /** Called live while dragging either handle, on keyboard adjustment, and on cancel restore. */
  readonly onChange: (range: TrimRange) => void;
  /** Called with the committed range and adjusted edge on drag release or keyboard nudge. */
  readonly onCommit?: ((range: TrimRange, edge: TrimEdge) => void) | undefined;
  /** Called with the initial range when a drag is cancelled or loses pointer capture; falls back to `onChange`. */
  readonly onCancel?: ((initial: TrimRange) => void) | undefined;
}

/** Active pointer drag state shared between the two trim handles. */
export interface TrimDragState {
  readonly edge: TrimEdge;
  readonly pointerId: number;
  readonly startClientX: number;
  readonly initialEdgeMs: number;
  readonly initial: TrimRange;
  latest: TrimRange;
}

type HandleKeyEvent = Pick<
  KeyboardEvent<HTMLDivElement>,
  "key" | "shiftKey" | "preventDefault" | "stopPropagation"
>;

type HandlePointerEvent = Pick<
  PointerEvent<HTMLDivElement>,
  "clientX" | "pointerId" | "button" | "pointerType" | "preventDefault" | "stopPropagation"
> & {
  readonly currentTarget: Pick<
    HTMLDivElement,
    "focus" | "setPointerCapture" | "releasePointerCapture" | "hasPointerCapture"
  >;
};

/**
 * Clamp a dragged or nudged edge inside `[0, durationMs]` while keeping at least `minGapMs`
 * between start and end (or `durationMs` when shorter).
 */
export function clampTrimRange(
  edge: TrimEdge,
  targetMs: number,
  current: TrimRange,
  durationMs: number,
  minGapMs: number = TRIM_MIN_GAP_MS,
): TrimRange {
  const maxMs = Math.max(0, Math.round(durationMs));
  const gap = Number.isFinite(minGapMs) ? Math.max(0, Math.round(minGapMs)) : TRIM_MIN_GAP_MS;
  const minGap = Math.min(gap, maxMs);
  const currentEnd = Math.min(maxMs, Math.max(0, Math.round(current.endMs)));
  const currentStart = Math.min(currentEnd, Math.max(0, Math.round(current.startMs)));
  const finiteTarget = Number.isFinite(targetMs) ? Math.round(targetMs) : 0;

  if (edge === "start") {
    const upper = Math.max(0, currentEnd - minGap);

    return { startMs: Math.min(upper, Math.max(0, finiteTarget)), endMs: currentEnd };
  }

  const lower = Math.min(maxMs, currentStart + minGap);

  return { startMs: currentStart, endMs: Math.max(lower, Math.min(maxMs, finiteTarget)) };
}

const trimKeyTargetMs = (
  key: string,
  shiftKey: boolean,
  valueMs: number,
  durationMs: number,
): number | "swallow" | null => {
  if (key === "ArrowLeft") return valueMs - (shiftKey ? TRIM_KEY_FINE_STEP_MS : TRIM_KEY_STEP_MS);

  if (key === "ArrowRight") return valueMs + (shiftKey ? TRIM_KEY_FINE_STEP_MS : TRIM_KEY_STEP_MS);

  if (key === "PageDown") return valueMs - TRIM_KEY_PAGE_STEP_MS;

  if (key === "PageUp") return valueMs + TRIM_KEY_PAGE_STEP_MS;

  if (key === "Home") return 0;

  if (key === "End") return durationMs;

  if (key === "ArrowUp" || key === "ArrowDown") return "swallow";

  return null;
};

const releaseCapture = (event: HandlePointerEvent): void => {
  if (event.currentTarget.hasPointerCapture(event.pointerId)) {
    event.currentTarget.releasePointerCapture(event.pointerId);
  }
};

/**
 * Build the ARIA attributes and pointer/keyboard handlers for a segment trim handle.
 *
 * Pointer events stop propagation so Base UI's seek slider never hijacks a handle drag; keyboard
 * slider keys likewise stop propagation so neither the seek slider nor player shortcuts interfere.
 */
export function buildTrimHandleProps({
  edge,
  trim,
  duration,
  trackRef,
  dragRef,
  onDragStart,
}: {
  readonly edge: TrimEdge;
  readonly trim: ScrubberTrim;
  readonly duration: number;
  readonly trackRef: RefObject<Pick<HTMLElement, "getBoundingClientRect"> | null>;
  readonly dragRef: RefObject<TrimDragState | null>;
  readonly onDragStart?: (() => void) | undefined;
}) {
  const durationMs = Math.max(0, Math.round(duration * 1000));
  const valueMs = edge === "start" ? trim.startMs : trim.endMs;
  const valueSeconds = valueMs / 1000;

  const commitDrag = (event: HandlePointerEvent): void => {
    const active = dragRef.current;

    if (active === null || active.edge !== edge || active.pointerId !== event.pointerId) return;
    event.stopPropagation();
    dragRef.current = null;
    releaseCapture(event);
    trim.onCommit?.(active.latest, edge);
  };

  const cancelDrag = (event: HandlePointerEvent): void => {
    const active = dragRef.current;

    if (active === null || active.edge !== edge || active.pointerId !== event.pointerId) return;
    event.stopPropagation();
    dragRef.current = null;
    releaseCapture(event);

    if (trim.onCancel !== undefined) trim.onCancel(active.initial);
    else trim.onChange(active.initial);
  };

  return {
    role: "slider" as const,
    tabIndex: 0,
    "data-slot": "scrubber-trim-handle" as const,
    "data-edge": edge,
    "aria-label": edge === "start" ? "Segment start" : "Segment end",
    "aria-valuemin": 0,
    "aria-valuemax": duration,
    "aria-valuenow": valueSeconds,
    "aria-valuetext": formatTimecode(valueSeconds),
    onKeyDown: (event: HandleKeyEvent) => {
      const target = trimKeyTargetMs(event.key, event.shiftKey, valueMs, durationMs);

      if (target === null) return;
      event.preventDefault();
      event.stopPropagation();

      if (target === "swallow") return;

      const next = clampTrimRange(edge, target, trim, durationMs, trim.minMs);

      trim.onChange(next);
      trim.onCommit?.(next, edge);
    },
    onPointerDown: (event: HandlePointerEvent) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();

      if (dragRef.current !== null) return;

      event.currentTarget.focus({ preventScroll: true });
      event.currentTarget.setPointerCapture(event.pointerId);

      const initial: TrimRange = { startMs: trim.startMs, endMs: trim.endMs };

      dragRef.current = {
        edge,
        pointerId: event.pointerId,
        startClientX: event.clientX,
        initialEdgeMs: valueMs,
        initial,
        latest: initial,
      };
      onDragStart?.();
      trim.onDragStart?.();
    },
    onPointerMove: (event: HandlePointerEvent) => {
      const active = dragRef.current;

      if (active === null || active.edge !== edge || active.pointerId !== event.pointerId) return;
      event.stopPropagation();

      const box = trackRef.current?.getBoundingClientRect();

      if (box === undefined || box.width <= 0) return;

      const deltaMs = ((event.clientX - active.startClientX) / box.width) * durationMs;

      const next = clampTrimRange(
        edge,
        active.initialEdgeMs + deltaMs,
        active.latest,
        durationMs,
        trim.minMs,
      );

      if (next.startMs === active.latest.startMs && next.endMs === active.latest.endMs) return;

      active.latest = next;
      trim.onChange(next);
    },
    onPointerUp: commitDrag,
    onPointerCancel: cancelDrag,
    onLostPointerCapture: cancelDrag,
    onClick: (event: Pick<MouseEvent<HTMLDivElement>, "stopPropagation">) => {
      event.stopPropagation();
    },
  };
}
