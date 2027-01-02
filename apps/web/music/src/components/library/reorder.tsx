import { cn } from "@/lib/utils";
import { GripVerticalIcon } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { DragEvent, KeyboardEvent } from "react";

import { toastFailure } from "@/lib/action";
import {
  afterIdFor,
  dragPositions,
  dropIndex,
  moveItem,
  orderToMoveFrom,
  sameOrder,
} from "@/lib/reorder";
import type { DragState, DropSide } from "@/lib/reorder";

const DRAG_IDLE_MS = 500;

const NO_DRAG = { id: null, over: null } as const;

/** Props that make a row a drag source and drop target. */
interface DragRowProps {
  readonly draggable: true;
  readonly onDragStart: (event: DragEvent<HTMLElement>) => void;
  readonly onDragOver: (event: DragEvent<HTMLElement>) => void;
  readonly onDrop: (event: DragEvent<HTMLElement>) => void;
  readonly onDragEnd: () => void;
}

/** Reordering for one list: drag and drop, arrow keys on a handle, and up/down buttons. */
export interface Reorder {
  /** Drag and drop on desktop. Stable for the list's life; it reads the drag when called. */
  readonly rowProps: (index: number) => DragRowProps;
  /** Where a dragged entry would land relative to this row, for the drop line. */
  readonly dropSide: (index: number) => DropSide | null;
  /**
   * Moves the entry at `index` by `delta` places (the keyboard and phone alternative). Stable for
   * the list's life.
   */
  readonly moveBy: (index: number, delta: number) => void;
  /** The index of the row being dragged, or null. A windowed list keeps its block rendered. */
  readonly dragging: number | null;
}

/**
 * Reorders the entries `ids`, calling `onMove` with the entry and the one it should now follow
 * (`anchor` at the top) and toasting if a move fails. The list itself comes back from the server's
 * live query. A drag follows its entries, not their indexes, so it survives the list changing
 * under it; it ends only if the dragged entry leaves. `rowProps` and `moveBy` stay the same
 * functions, so rows memoized on them only re-render for their drop line.
 */
export const useReorder = <Id extends string>(
  ids: ReadonlyArray<Id>,
  anchor: Id | null,
  onMove: (id: Id, afterId: Id | null) => Promise<void>,
): Reorder => {
  const [drag, setDrag] = useState<DragState<Id>>(NO_DRAG);
  const positions = dragPositions(ids, drag);

  if (drag.id !== null && positions === null) setDrag(NO_DRAG);

  const expected = useRef<ReadonlyArray<ReadonlyArray<Id>>>([]);

  const latest = useRef({ ids, anchor, onMove, drag });

  useLayoutEffect(() => {
    latest.current = { ids, anchor, onMove, drag };
  });

  const dragging = drag.id !== null;
  const lastDragOver = useRef(0);

  useEffect(() => {
    if (!dragging) return undefined;

    lastDragOver.current = performance.now();

    const onDragOver = () => {
      lastDragOver.current = performance.now();
    };

    const onPointer = () => {
      if (performance.now() - lastDragOver.current > DRAG_IDLE_MS) setDrag(NO_DRAG);
    };

    window.addEventListener("dragover", onDragOver, { capture: true, passive: true });
    window.addEventListener("pointermove", onPointer, { passive: true });
    window.addEventListener("pointerdown", onPointer, { passive: true });

    return () => {
      window.removeEventListener("dragover", onDragOver, { capture: true });
      window.removeEventListener("pointermove", onPointer);
      window.removeEventListener("pointerdown", onPointer);
    };
  }, [dragging]);

  const handlers = useMemo(() => {
    const move = (id: Id, to: (from: number, base: ReadonlyArray<Id>) => number) => {
      const { ids: current, anchor: top, onMove: report } = latest.current;

      if (sameOrder(expected.current.at(-1) ?? [], current)) expected.current = [];

      const base = orderToMoveFrom(current, expected.current);
      const from = base.indexOf(id);
      const target = to(from, base);

      if (from === -1 || target === from || target < 0 || target >= base.length) return;
      expected.current = [
        ...(base === current ? [current] : expected.current),
        moveItem(base, from, target),
      ];
      report(id, afterIdFor(base, from, target, top)).catch((cause: unknown) => {
        toastFailure(cause);
        expected.current = [];
      });
    };

    const reset = () => setDrag(NO_DRAG);

    const rowProps = (index: number): DragRowProps => ({
      draggable: true,
      onDragStart: (event) => {
        const id = latest.current.ids[index];

        if (id === undefined) return;
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", id);
        setDrag({ id, over: null });
      },
      onDragOver: (event) => {
        const id = latest.current.ids[index];

        if (latest.current.drag.id === null || id === undefined) return;
        event.preventDefault();
        const box = event.currentTarget.getBoundingClientRect();
        const side = event.clientY < box.top + box.height / 2 ? "before" : "after";

        setDrag((current) =>
          current.id === null || (current.over?.id === id && current.over.side === side)
            ? current
            : { ...current, over: { id, side } },
        );
      },
      onDrop: (event) => {
        event.preventDefault();
        const { id, over } = latest.current.drag;

        if (id !== null && over !== null) {
          move(id, (from, base) => {
            const target = base.indexOf(over.id);

            return target === -1 ? from : dropIndex(from, target, over.side);
          });
        }

        reset();
      },
      onDragEnd: reset,
    });

    const moveBy = (index: number, delta: number) => {
      const id = latest.current.ids[index];

      if (id !== undefined) move(id, (from) => from + delta);
    };

    return { rowProps, moveBy };
  }, []);

  return {
    ...handlers,
    dropSide: (index) => {
      const over = positions?.over ?? null;

      return over !== null && over.index === index && positions?.from !== index ? over.side : null;
    },
    dragging: positions?.from ?? null,
  };
};

const KEY_STEPS = new Map([
  ["ArrowUp", -1],
  ["ArrowDown", 1],
]);

/**
 * The drag handle. Focus it and press the arrow keys to move the entry without a mouse; screen
 * readers hear how.
 */
export function ReorderHandle({
  label,
  index,
  count,
  reorder,
  className,
}: {
  readonly label: string;
  readonly index: number;
  readonly count: number;
  readonly reorder: Pick<Reorder, "moveBy">;
  readonly className?: string;
}) {
  const hintId = useId();

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const delta = KEY_STEPS.get(event.key);

    if (delta === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    reorder.moveBy(index, delta);
  };

  return (
    <>
      <button
        type="button"
        aria-label={`Move ${label}`}
        aria-describedby={hintId}
        onKeyDown={onKeyDown}
        className={cn(
          "relative flex size-7 shrink-0 cursor-grab items-center justify-center rounded-sm text-text-muted outline-none hover:text-text focus-visible:ring-2 focus-visible:ring-ring/50 active:cursor-grabbing",
          className,
        )}
      >
        <GripVerticalIcon aria-hidden className="size-4" />
      </button>
      <span id={hintId} hidden>
        Position {index + 1} of {count}. Press the up or down arrow to move it.
      </span>
    </>
  );
}
