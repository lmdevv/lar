import { dayTitle, monthTitle, shortDay } from "@lar-media/photos-core/dates";
import type { Selection } from "@lar-media/photos-core/selection";
import { memo } from "react";

import type { Block, Metrics } from "./layout";
import { PhotoTile } from "./photo-tile";
import type { TileActions } from "./photo-tile";

/**
 * One month: its heading, the rows from `start` up to `end`, the row at `kept` wherever it is, and a
 * plain pattern where its photos are not loaded. The rows are a grid of their own, whose row numbers are exact where a grid of the
 * whole timeline could only guess them.
 */
export const MonthSection = memo(function MonthSection({
  block,
  start,
  end,
  kept,
  metrics,
  selected,
  selectable,
  picking,
  tabbable,
  awaited,
  actions,
}: {
  readonly block: Block;
  readonly start: number;
  readonly end: number;
  /** The row that has the focus, when it is in this month. */
  readonly kept: number | null;
  readonly metrics: Metrics;
  readonly selected: Selection["photos"];
  /** Whether photos can be selected. */
  readonly selectable: boolean;
  readonly picking: boolean;
  /** The id of the tile in the tab order, when it is in this month. */
  readonly tabbable: string | null;
  /** Whether photos of it are on their way. */
  readonly awaited: boolean;
  readonly actions: TileActions;
}) {
  const heading = `month-${block.month}`;
  const waiting = block.height - block.rowsEnd;

  const rows = block.rows.flatMap((row, index) =>
    (index >= start && index < end) || index === kept ? [{ row, index }] : [],
  );

  return (
    <section
      aria-labelledby={heading}
      className="absolute inset-x-0"
      style={{ top: block.top, height: block.height }}
    >
      <h2
        id={heading}
        className="flex items-end px-3 pb-1 text-heading/heading font-semibold tracking-tight"
        style={{ height: metrics.monthHeight }}
      >
        {monthTitle(block.month)}
      </h2>
      <div
        role="grid"
        aria-labelledby={heading}
        aria-multiselectable={selectable}
        aria-busy={awaited}
        aria-rowcount={block.done ? block.rows.length : -1}
      >
        {rows.map(({ row, index: rowIndex }) => (
          <div key={row.first} role="row" aria-rowindex={rowIndex + 1}>
            {row.days.map((day) => (
              <span
                key={day.day}
                aria-hidden
                className="@container absolute truncate text-label/label font-medium text-text-muted"
                style={{ left: day.left, width: day.width, top: row.photoTop - 24 }}
              >
                <span className="pl-3 @max-[6rem]:hidden">{dayTitle(day.day)}</span>
                <span className="hidden pl-1.5 @max-[6rem]:inline">{shortDay(day.day)}</span>
              </span>
            ))}
            <div
              role="presentation"
              className="absolute inset-x-0"
              style={{ top: row.photoTop, height: row.height }}
            >
              {row.boxes.map((box, index) => {
                const tile = block.tiles[row.first + index];

                return tile === undefined ? null : (
                  <PhotoTile
                    key={tile.id}
                    tile={tile}
                    left={box.left}
                    width={box.width}
                    selected={selected.has(tile.id)}
                    selectable={selectable}
                    picking={picking}
                    tabbable={tile.id === tabbable}
                    actions={actions}
                  />
                );
              })}
            </div>
          </div>
        ))}
      </div>
      {waiting > 0 ? (
        <div
          aria-hidden
          data-slot="waiting-photos"
          className="absolute inset-x-0 bg-surface"
          style={{
            top: block.rowsEnd,
            height: waiting,
            backgroundImage: `linear-gradient(to right, var(--color-page) ${metrics.gap}px, transparent 0), linear-gradient(to bottom, transparent ${metrics.rowHeight}px, var(--color-page) 0)`,
            backgroundSize: `${metrics.rowHeight + metrics.gap}px ${metrics.rowHeight + metrics.gap}px`,
          }}
        />
      ) : null}
    </section>
  );
});
