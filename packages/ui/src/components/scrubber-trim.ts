import { formatTimecode } from "@lar-media/ui/lib/timecode";
import type { RefObject } from "react";

/** Minimum allowed duration between segment trim handles, in milliseconds. */
export const TRIM_MIN_GAP_MS = 2_000;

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
  /** Called live while dragging either handle, and on keyboard arrow adjustment. */
  readonly onChange: (range: TrimRange) => void;
  /** Optional callback when drag ends. */
  readonly onCommit?: ((range: TrimRange) => void) | undefined;
}

/** Active pointer drag state shared between the two trim handles. */
export interface TrimDragState {
  readonly edge: TrimEdge;
  readonly pointerId: number;
  latest: TrimRange;
}

/** Minimal keyboard event surface read by a trim handle. */
export interface TrimKeyEvent {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly preventDefault: () => void;
  readonly stopPropagation: () => void;
}

/** Minimal pointer target surface used to focus and capture a trim handle drag. */
interface TrimPointerTarget {
  readonly focus?: ((options?: FocusOptions) => void) | undefined;
  readonly setPointerCapture?: ((pointerId: number) => void) | undefined;
  readonly releasePointerCapture?: ((pointerId: number) => void) | undefined;
  readonly hasPointerCapture?: ((pointerId: number) => boolean) | undefined;
}

/** Minimal pointer event surface read by a trim handle. */
export interface TrimPointerEvent {
  readonly clientX: number;
  readonly pointerId: number;
  readonly button: number;
  readonly pointerType: string;
  readonly preventDefault: () => void;
  readonly stopPropagation: () => void;
  readonly currentTarget: TrimPointerTarget;
}

/** Minimal track geometry surface needed to convert pointer positions to timestamps. */
export interface TrimTrackMeasure {
  readonly getBoundingClientRect: () => { readonly left: number; readonly width: number };
}

/** ARIA attributes and pointer/keyboard handlers spread onto a trim handle element. */
export interface TrimHandleProps {
  readonly role: "slider";
  readonly tabIndex: 0;
  readonly "data-slot": "scrubber-trim-handle";
  readonly "data-edge": TrimEdge;
  readonly "aria-label": string;
  readonly "aria-valuemin": number;
  readonly "aria-valuemax": number;
  readonly "aria-valuenow": number;
  readonly "aria-valuetext": string;
  readonly onKeyDown: (event: TrimKeyEvent) => void;
  readonly onPointerDown: (event: TrimPointerEvent) => void;
  readonly onPointerMove: (event: TrimPointerEvent) => void;
  readonly onPointerUp: (event: TrimPointerEvent) => void;
  readonly onPointerCancel: (event: TrimPointerEvent) => void;
  readonly onClick: (event: { readonly stopPropagation: () => void }) => void;
}

/**
 * Clamp a dragged or nudged edge inside `[0, durationMs]` while keeping at least
 * {@link TRIM_MIN_GAP_MS} between start and end (or `durationMs` when shorter).
 */
export function clampTrimRange(
  edge: TrimEdge,
  targetMs: number,
  current: TrimRange,
  durationMs: number,
): TrimRange {
  const maxMs = Math.max(0, Math.round(durationMs));
  const minGap = Math.min(TRIM_MIN_GAP_MS, maxMs);
  const currentEnd = Math.min(maxMs, Math.max(0, Math.round(current.endMs)));
  const currentStart = Math.min(currentEnd, Math.max(0, Math.round(current.startMs)));
  const finiteTarget = Number.isFinite(targetMs) ? Math.round(targetMs) : 0;

  if (edge === "start") {
    const upper = Math.max(0, currentEnd - minGap);
    const startMs = Math.min(upper, Math.max(0, finiteTarget));

    return { startMs, endMs: currentEnd };
  }

  const lower = Math.min(maxMs, currentStart + minGap);
  const endMs = Math.max(lower, Math.min(maxMs, finiteTarget));

  return { startMs: currentStart, endMs };
}

const trimKeyDeltaMs = (key: string, shiftKey: boolean): number | null => {
  if (key === "ArrowLeft") return -(shiftKey ? TRIM_KEY_FINE_STEP_MS : TRIM_KEY_STEP_MS);

  if (key === "ArrowRight") return shiftKey ? TRIM_KEY_FINE_STEP_MS : TRIM_KEY_STEP_MS;

  if (key === "PageDown") return -TRIM_KEY_PAGE_STEP_MS;

  if (key === "PageUp") return TRIM_KEY_PAGE_STEP_MS;

  return null;
};

/**
 * Build the ARIA attributes and pointer/keyboard handlers for a segment trim handle.
 *
 * Pointer events stop propagation so Base UI's seek slider never hijacks a handle drag; keyboard
 * arrow and page nudges likewise stop propagation so player shortcuts stay out of the way.
 */
export function buildTrimHandleProps({
  edge,
  trim,
  duration,
  trackRef,
  dragRef,
}: {
  readonly edge: TrimEdge;
  readonly trim: ScrubberTrim;
  readonly duration: number;
  readonly trackRef: RefObject<TrimTrackMeasure | null>;
  readonly dragRef: RefObject<TrimDragState | null>;
}): TrimHandleProps {
  const durationMs = Math.max(0, Math.round(duration * 1000));
  const valueMs = edge === "start" ? trim.startMs : trim.endMs;
  const valueSeconds = valueMs / 1000;

  const finishDrag = (event: TrimPointerEvent): void => {
    const active = dragRef.current;

    if (active === null || active.edge !== edge || active.pointerId !== event.pointerId) return;
    event.stopPropagation();
    dragRef.current = null;

    if (event.currentTarget.hasPointerCapture?.(event.pointerId) === true) {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    }

    trim.onCommit?.(active.latest);
  };

  return {
    role: "slider",
    tabIndex: 0,
    "data-slot": "scrubber-trim-handle",
    "data-edge": edge,
    "aria-label": edge === "start" ? "Segment start" : "Segment end",
    "aria-valuemin": 0,
    "aria-valuemax": duration,
    "aria-valuenow": valueSeconds,
    "aria-valuetext": formatTimecode(valueSeconds),
    onKeyDown: (event) => {
      const delta = trimKeyDeltaMs(event.key, event.shiftKey);

      if (delta === null) return;
      event.preventDefault();
      event.stopPropagation();

      const next = clampTrimRange(edge, valueMs + delta, trim, durationMs);

      trim.onChange(next);
    },
    onPointerDown: (event) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.focus?.({ preventScroll: true });
      event.currentTarget.setPointerCapture?.(event.pointerId);

      dragRef.current = {
        edge,
        pointerId: event.pointerId,
        latest: { startMs: trim.startMs, endMs: trim.endMs },
      };
    },
    onPointerMove: (event) => {
      const active = dragRef.current;

      if (active === null || active.edge !== edge || active.pointerId !== event.pointerId) return;
      event.stopPropagation();

      const box = trackRef.current?.getBoundingClientRect();

      if (box === undefined || box.width <= 0) return;

      const fraction = Math.min(1, Math.max(0, (event.clientX - box.left) / box.width));
      const next = clampTrimRange(edge, fraction * durationMs, active.latest, durationMs);

      active.latest = next;
      trim.onChange(next);
    },
    onPointerUp: finishDrag,
    onPointerCancel: finishDrag,
    onClick: (event) => {
      event.stopPropagation();
    },
  };
}
