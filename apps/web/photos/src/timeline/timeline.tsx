import { blocksBetween } from "@lar-media/photos-core/places";
import type { Place } from "@lar-media/photos-core/places";
import {
  NOTHING,
  isPicking,
  pickedAt,
  selectThrough,
  settleSelection,
  togglePhoto,
  wantsOfSelection,
} from "@lar-media/photos-core/selection";
import type { Selection } from "@lar-media/photos-core/selection";
import type {
  MonthBucket,
  MonthTiles,
  Order,
  Picked,
  Spot,
  Want,
} from "@lar-media/photos-core/tile";
import { unlessYielding } from "@lar-media/ui/lib/focus-policy";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";

import { DateScrubber } from "./date-scrubber";
import type { Block, TimelineLayout } from "./layout";
import { MonthSection } from "./month-section";
import { followPhoto, stepFrom } from "./moves";
import type { Direction } from "./moves";
import type { TileActions } from "./photo-tile";
import { usePress } from "./use-press";
import { SAME_PLACE, bandHolds, lastTop, nextView } from "./view";
import { findTile, rowBottom, rowIndexOf, rowsBetween, wantsBetween } from "./viewport";

/** How long a drag of the date scrubber rests on a month before its photos load. */
const REST_MS = 120;

const ARROWS = new Map<string, Direction>([
  ["ArrowLeft", "left"],
  ["ArrowRight", "right"],
  ["ArrowUp", "up"],
  ["ArrowDown", "down"],
]);

const NO_WANTS: ReadonlyArray<Want> = [];

interface Section {
  readonly block: Block;
  readonly start: number;
  readonly end: number;
  readonly kept: number | null;
}

/** The wants with each month once, asking for the most any of them does. */
const eachOnce = (wants: ReadonlyArray<Want>): ReadonlyArray<Want> => {
  const counts = new Map<string, number>();

  for (const { month, count } of wants) counts.set(month, Math.max(count, counts.get(month) ?? 0));

  return [...counts].map(([month, count]) => ({ month, count }));
};

/** The id of the one photo in the tab order: the last one used while it is drawn, else the first. */
const tabStop = (sections: ReadonlyArray<Section>, cursor: Spot | null): string | null => {
  let first: string | null = null;

  for (const { block, start, end, kept } of sections) {
    const row = block.rows[start];

    if (row !== undefined && end > start) first ??= block.tiles[row.first]?.id ?? null;

    if (cursor !== null && cursor.month === block.month) {
      const index = block.tiles.findIndex((tile) => tile.id === cursor.id);
      const at = index === -1 ? -1 : rowIndexOf(block, index);

      if ((at >= start && at < end) || (at !== -1 && at === kept)) return cursor.id;
    }
  }

  return first;
};

/** What a {@link Timeline} needs. */
export interface TimelineProps {
  /** The months in `order`, each once. */
  readonly months: ReadonlyArray<MonthBucket>;
  /**
   * The loaded tiles by month. Give a new map, and a new entry for each month that changed, when
   * tiles arrive or change.
   */
  readonly tiles: ReadonlyMap<string, MonthTiles>;
  /**
   * Hears which tiles the timeline needs now, in the order they are wanted, each time that changes.
   * Load them into `tiles` and keep them there; a month left out is no longer needed.
   *
   * A month can turn out to hold no photos though `months` still counts some. It then takes no room
   * and is not asked for, so keep its empty finished entry for as long as `months` counts it.
   * Without the entry it would take room, be asked for, and turn out empty over and over.
   */
  readonly onWant: (wants: ReadonlyArray<Want>) => void;
  /** The order of the months and of their tiles; the newest first unless it says otherwise. */
  readonly order?: Order;
  readonly selection: Selection;
  readonly onSelectionChange: (selection: Selection) => void;
  /** Whether photos can be selected here, which they can unless it says otherwise. */
  readonly selectable?: boolean;
  /** Hears the photo a person opens. */
  readonly onOpen: (spot: Spot) => void;
  /** Whether a photo is open over the timeline, which then leaves every key to it. */
  readonly covered?: boolean;
  /** The photo open over the timeline, which keeps it in view, for when the person comes back. */
  readonly at?: Spot | null;
  /**
   * The height of the bar that stays over the top of the page. What is between the bar and the
   * timeline scrolls away with the page, and stays where it is while the timeline is at its top.
   */
  readonly insetTop: number;
}

/**
 * A whole photo collection by date, in rows that fill the width. It scrolls with the page, draws
 * only the rows near the view, and asks for the tiles it lacks. What the person looks at stays put
 * while the months above it load.
 */
export function Timeline({
  months,
  tiles,
  onWant,
  order = "newest",
  selection,
  onSelectionChange,
  selectable = true,
  onOpen,
  covered = false,
  at = null,
  insetTop,
}: TimelineProps) {
  const root = useRef<HTMLDivElement>(null);
  const isSelecting = isPicking(selection);
  const [view, tell] = useReducer(nextView, null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [cursor, setCursor] = useState<Spot | null>(null);
  const [focused, setFocused] = useState(false);
  const [dragging, setDragging] = useState(false);
  /** The last layout that held the cursor's photo, to find who takes its place. */
  const cursorIn = useRef<TimelineLayout | null>(null);
  /** The layout the selection was last brought up to date with. */
  const settledIn = useRef<TimelineLayout | null>(null);

  /** Whether a pointer was used last and not a key, so a photo has the focus only for a moment. */
  const byPointer = useRef(false);
  const press = usePress((id) => pick(id, false));

  /** Where the page shows the timeline from: the first pixel of it under the bar. */
  const readTop = useCallback(
    () => insetTop - (root.current?.getBoundingClientRect().top ?? insetTop),
    [insetTop],
  );

  useLayoutEffect(() => {
    const measure = () => {
      const width = Math.floor(root.current?.getBoundingClientRect().width ?? 0);
      const height = Math.max(1, window.innerHeight - insetTop);

      setSize((last) =>
        last.width === width && last.height === height ? last : { width, height },
      );
    };

    measure();

    const observer = new ResizeObserver(measure);

    if (root.current !== null) observer.observe(root.current);

    window.addEventListener("resize", measure);

    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [insetTop]);

  // The rows are in the page already, at their new places, so the page moves before it paints.
  const settle = useEffectEvent(() => {
    if (view === null) return;

    // At its top the timeline has nothing to hold in place, so what is above it stays in view.
    if (view.top === 0 && readTop() < 0) return;

    const by = view.top - readTop();

    if (Math.abs(by) >= 1) window.scrollBy({ top: by, behavior: "instant" });
  });

  const moves = view?.moves;

  useLayoutEffect(() => settle(), [moves]);

  const tellChange = useEffectEvent(() =>
    tell({
      kind: "changed",
      months,
      tiles,
      ...size,
      top: readTop(),
      picking: isSelecting,
      order,
    }),
  );

  // After the move above, so a move and new photos in one update do not read the place before it.
  useLayoutEffect(() => tellChange(), [months, tiles, size, isSelecting, order]);

  const onScroll = useEffectEvent(() => {
    if (view === null) return;

    const top = readTop();

    // The page also moves by itself, to keep the photos in place under the finger.
    if (Math.abs(top - view.top) > SAME_PLACE) press.scrolled();

    if (view.held !== null || view.before !== null || !bandHolds(view, top)) {
      tell({ kind: "scrolled", top });
    }
  });

  useEffect(() => {
    const listen = () => onScroll();

    window.addEventListener("scroll", listen, { passive: true });

    return () => window.removeEventListener("scroll", listen);
  }, []);

  const layout = view?.layout ?? null;

  // The row with the focus stays in the page when it scrolls away, so the focus is not lost.
  const kept = layout === null || cursor === null || !focused ? null : findTile(layout, cursor);
  const keptMonth = focused ? cursor?.month : undefined;

  const wants = useMemo(() => {
    if (view === null) return NO_WANTS;

    const focusedIn = view.layout.blocks.filter(({ month }) => month === keptMonth);

    return eachOnce([
      ...wantsBetween(view.layout, view.band.from, view.band.to),
      ...focusedIn.map(({ month, loaded, count }) => ({
        month,
        count: loaded === 0 ? count : loaded,
      })),
      ...wantsOfSelection(selection, view.layout),
    ]);
  }, [view, selection, keptMonth]);

  const sayWants = useEffectEvent(() => onWant(wants));
  const wanted = JSON.stringify(wants);

  useEffect(() => {
    if (!dragging) {
      sayWants();

      return undefined;
    }

    const timer = setTimeout(() => sayWants(), REST_MS);

    return () => clearTimeout(timer);
  }, [wanted, dragging]);

  const settleSelected = useEffectEvent(() => {
    if (layout === null) return;

    const settled = settleSelection(selection, layout, settledIn.current);

    // A click before the page draws the settled selection starts from the one before. It is then
    // settled again, from the same layout.
    if (settled === selection) settledIn.current = layout;
    else onSelectionChange(settled);
  });

  useEffect(() => settleSelected(), [layout, selection]);

  /**
   * Keeps the cursor on its photo wherever the layout puts it, or on its neighbor once it is gone,
   * and gives back the focus that a photo drawn anew in another row loses.
   */
  const followCursor = useEffectEvent(() => {
    if (layout === null || cursor === null) return;

    if (findTile(layout, cursor) === null) {
      const next = followPhoto(cursorIn.current ?? layout, layout, cursor);

      if (next !== null && (next.id !== cursor.id || next.month !== cursor.month)) setCursor(next);

      return;
    }

    cursorIn.current = layout;

    if (focused && document.activeElement === document.body) focusOn(cursor.id);
  });

  useLayoutEffect(() => followCursor(), [layout, cursor]);

  const focusOn = (id: string): void =>
    root.current
      ?.querySelector<HTMLElement>(`[data-tile="${CSS.escape(id)}"]`)
      ?.focus({ preventScroll: true });

  /** A photo's month and date now; null once it is not loaded. */
  const photoAt = (id: string | undefined): Picked | null => {
    for (const { month, tiles: loaded } of layout?.blocks ?? []) {
      const tile = loaded.find((each) => each.id === id);

      if (tile !== undefined) return { ...tile, month };
    }

    return null;
  };

  /** A photo the person used is where the arrow keys go from, unless another one has the focus. */
  const goFrom = (photo: Spot): void => {
    if (!focused) setCursor(photo);
  };

  const pick = (id: string, through: boolean): void => {
    const photo = photoAt(id);

    if (photo === null || layout === null || !selectable) return;

    goFrom(photo);
    onSelectionChange(
      through ? selectThrough(selection, photo, layout) : togglePhoto(selection, photo),
    );
  };

  const open = (id: string): void => {
    const photo = photoAt(id);

    if (photo === null) return;

    goFrom(photo);
    onOpen(photo);
  };

  const handlers = useRef({ pick, open, isSelecting, selectable });

  useLayoutEffect(() => {
    handlers.current = { pick, open, isSelecting, selectable };
  });

  const actions = useMemo<TileActions>(
    () => ({
      press: (id, event) => {
        const { current } = handlers;

        if (!press.isOn(id, event)) return;

        if (current.selectable && (event.shiftKey || current.isSelecting)) {
          current.pick(id, event.shiftKey);
        } else current.open(id);
      },
      pick: (id, event) => {
        if (press.isOn(id, event)) handlers.current.pick(id, event.shiftKey);
      },
    }),
    [press],
  );

  /** The first photo wholly in view, where the arrow keys start with no photo to go from. */
  const firstInView = (): Spot | null => {
    if (layout === null) return null;

    const top = readTop();

    for (const block of blocksBetween(layout, top, top + size.height)) {
      const row = block.rows.find((each) => block.top + each.photoTop >= top);
      const tile = row === undefined ? undefined : block.tiles[row.first];

      if (tile !== undefined) return { month: block.month, id: tile.id };
    }

    return null;
  };

  /** Whether a person sees a photo: half of it, or as much as there is room for. */
  const inView = (spot: Spot): boolean => {
    const found = layout === null ? null : findTile(layout, spot);

    if (found === null) return false;

    const top = readTop();
    const photoTop = found.block.top + found.row.photoTop;
    const seen = Math.min(photoTop + found.row.height, top + size.height) - Math.max(photoTop, top);

    return seen >= Math.min(found.row.height, size.height) / 2;
  };

  /** Puts the cursor on a photo, with its whole row, date included, in view. */
  const bringIntoView = (spot: Spot): void => {
    const found = layout === null ? null : findTile(layout, spot);

    if (found === null) return;

    const top = readTop();
    const rowTop = found.block.top + (found.rowIndex === 0 ? 0 : found.row.top);
    const rowEnd = found.block.top + rowBottom(found.row);

    setCursor(spot);

    if (rowTop < top) tell({ kind: "shown", top: rowTop });
    else if (rowEnd > top + size.height) tell({ kind: "shown", top: rowEnd - size.height });
  };

  /** Focuses a photo, in view. */
  const goTo = (spot: Spot): void => {
    flushSync(() => bringIntoView(spot));
    focusOn(spot.id);
  };

  const followOpen = useEffectEvent(() => {
    if (at !== null) bringIntoView(at);
  });

  useEffect(() => followOpen(), [layout, at?.id]);

  /** Tab enters at the last photo used while it is in view, else at the first one that is. */
  const setTabStop = (): void => {
    if (focused || (cursor !== null && inView(cursor))) return;

    const first = firstInView();

    if (first !== null) flushSync(() => setCursor(first));
  };

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (layout === null || covered) return;

    const presses = event.key === " " || event.key === "Enter";
    const { target } = event;

    const on = presses && target instanceof HTMLElement ? photoAt(target.dataset["tile"]) : null;

    // A key acts once on a photo the person sees. One out of view only comes back into view.
    if (on !== null && !event.defaultPrevented) {
      if (event.repeat || !inView(on)) {
        event.preventDefault();

        if (!event.repeat) goTo(on);

        return;
      }
    }

    if (event.ctrlKey || event.metaKey || event.altKey) return;

    if (event.key === "Tab") setTabStop();

    const direction = ARROWS.get(event.key);

    if (direction !== undefined) {
      unlessYielding(() => {
        const last = cursor === null ? null : pickedAt(layout, cursor);
        const from = last !== null && (focused || inView(last)) ? last : null;

        // With nowhere to go yet, the photo comes back into view, and those beside it load.
        const to = from === null ? firstInView() : (stepFrom(layout, from, direction) ?? from);

        if (to === null) return;

        if (selectable && event.shiftKey && from !== null && to !== from) {
          onSelectionChange(selectThrough(selection, to, layout));
        }

        goTo(to);
      })(event);
    } else if (event.key === " " && on !== null && selectable) {
      unlessYielding(() => pick(on.id, event.shiftKey))(event);
    } else if (event.key === "Escape" && isSelecting) {
      unlessYielding(() => onSelectionChange(NOTHING))(event);
    }
  });

  useEffect(() => {
    const listen = (event: KeyboardEvent) => {
      byPointer.current = false;
      onKeyDown(event);
    };

    const onPointerDown = () => {
      byPointer.current = true;
    };

    // A photo drawn anew loses the focus without a blur, so what takes it next says so.
    const onFocusIn = (event: FocusEvent) => {
      if (event.target instanceof Node && root.current?.contains(event.target) !== true) {
        setFocused(false);
      }
    };

    document.addEventListener("keydown", listen);
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });

    return () => {
      document.removeEventListener("keydown", listen);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("pointerdown", onPointerDown, { capture: true });
    };
  }, []);

  const jump = useCallback((place: Place) => tell({ kind: "jumped", place }), []);

  const sections: Array<Section> =
    view === null
      ? []
      : blocksBetween(view.layout, view.band.from, view.band.to).map((block) => {
          const { start, end } = rowsBetween(block, view.band.from, view.band.to);

          return {
            block,
            start,
            end,
            kept: block.month === kept?.block.month ? kept.rowIndex : null,
          };
        });

  if (kept !== null && sections.every(({ block }) => block.month !== kept.block.month)) {
    sections.push({ block: kept.block, start: 0, end: 0, kept: kept.rowIndex });
    sections.sort((one, other) => one.block.top - other.block.top);
  }

  const tabbable = tabStop(sections, cursor);

  return (
    <>
      <div
        ref={root}
        data-slot="timeline"
        onFocus={(event) => {
          const id = event.target.closest<HTMLElement>("[data-tile]")?.dataset["tile"];

          if (id === undefined) return;

          setFocused(!byPointer.current);

          if (id !== cursor?.id) setCursor(photoAt(id));
        }}
        onBlur={() => setFocused(false)}
        onContextMenu={(event) => {
          if (press.isLong()) event.preventDefault();
        }}
        className="relative w-full select-none [overflow-anchor:none]"
        style={{ height: view?.layout.height ?? 0 }}
      >
        {view === null
          ? null
          : sections.map(({ block, start, end, kept: keptRow }) => (
              <MonthSection
                key={block.month}
                block={block}
                start={start}
                end={end}
                kept={keptRow}
                metrics={view.layout.metrics}
                selected={selection.photos}
                selectable={selectable}
                picking={isSelecting}
                tabbable={tabbable}
                awaited={
                  !block.done &&
                  wants.some(({ month, count }) => month === block.month && count > block.loaded)
                }
                actions={actions}
              />
            ))}
      </div>
      {view === null ? null : (
        <DateScrubber
          layout={view.layout}
          height={view.height}
          top={view.top}
          lastTop={lastTop(view)}
          insetTop={insetTop}
          readTop={readTop}
          onJump={jump}
          onDrag={setDragging}
        />
      )}
    </>
  );
}
