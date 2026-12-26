import { Spinner } from "@lar-media/ui/components/spinner";
import { XIcon } from "lucide-react";
import type { ReactNode } from "react";

import { NOTHING, isPicking } from "./selection";
import type { Selection } from "./selection";

/**
 * Covers the top bar while photos are selected: how many, a way to clear them, and what can be done
 * with them. It says the number to a screen reader each time it changes.
 *
 * @param actionsFor - Draws the actions on the selected photos. It is not asked while a range is still
 *   loading, so no action reaches a part of one.
 */
export function SelectionBar({
  selection,
  onSelectionChange,
  height,
  actionsFor,
}: {
  readonly selection: Selection;
  readonly onSelectionChange: (selection: Selection) => void;
  readonly height: number;
  readonly actionsFor?: (ids: ReadonlySet<string>) => ReactNode;
}) {
  const count = selection.photos.size;

  return (
    <>
      <p role="status" className="sr-only">
        {count === 0 ? "" : `${count.toLocaleString()} selected`}
      </p>
      {isPicking(selection) ? (
        <div
          role="toolbar"
          aria-label="Selection"
          className="fixed inset-x-0 top-0 z-40 flex items-center gap-2 border-b border-hairline bg-page px-1"
          style={{ height }}
        >
          <button
            type="button"
            aria-label="Clear selection"
            title="Clear selection"
            onClick={() => onSelectionChange(NOTHING)}
            className="flex size-10 cursor-pointer items-center justify-center rounded-pill transition-colors hover:bg-text/10"
          >
            <XIcon className="size-5" strokeWidth={1.75} aria-hidden />
          </button>
          <span aria-hidden className="text-lead/body font-semibold tabular-nums">
            {count.toLocaleString()}
          </span>
          {selection.gathering === null ? null : <Spinner label="Selecting" />}
          <div className="ml-auto flex items-center gap-1">
            {selection.gathering === null ? actionsFor?.(selection.ids) : null}
          </div>
        </div>
      ) : null}
    </>
  );
}
