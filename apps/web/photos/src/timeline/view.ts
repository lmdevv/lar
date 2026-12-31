/**
 * The timeline's state as the person scrolls and photos load: the layout, where the view starts,
 * and the band of rows to draw. A pure reducer, so what the person looks at staying put is a
 * property of these functions and not of a browser.
 */
import { topOfPlace } from "@lar-media/photos-core/places";
import type { Place } from "@lar-media/photos-core/places";
import type { MonthBucket, MonthTiles, Order } from "@lar-media/photos-core/tile";

import { layoutTimeline } from "./layout";
import type { TimelineLayout } from "./layout";
import { anchorAt, topOfAnchor, topOfFirst, waitsBetween } from "./viewport";
import type { Anchor } from "./viewport";

/** The stretch of the timeline whose rows are drawn. */
interface Band {
  readonly from: number;
  readonly to: number;
}

/** What the timeline shows. */
export interface View {
  readonly layout: TimelineLayout;
  /** The height of the page the timeline shows through. */
  readonly height: number;
  /** Where the page must show the timeline from, as of `moves`. */
  readonly top: number;
  /** Goes up each time the page must be put at `top`: a jump, or a layout that changed. */
  readonly moves: number;
  readonly band: Band;
  /**
   * The place the person jumped to, until the photos there are loaded or they scroll away. Until
   * then the place holds, and from then on the photos in view do.
   */
  readonly held: Place | null;
  /**
   * What was in view before the page's width changed, until the person moves on. Each new width
   * starts from it, so a phone turned back and forth comes back to the same photos.
   */
  readonly before: Anchor | null;
}

/** What happened to the view. */
export type ViewEvent =
  | {
      /** The photos, or the page's size, may have changed while the page showed `top`. */
      readonly kind: "changed";
      readonly months: ReadonlyArray<MonthBucket>;
      readonly tiles: ReadonlyMap<string, MonthTiles>;
      readonly width: number;
      readonly height: number;
      readonly top: number;
      /** Whether the person is selecting photos, so even at the top none may move away. */
      readonly picking: boolean;
      /** The order of the photos; the newest first unless it says otherwise. */
      readonly order?: Order;
    }
  | { readonly kind: "scrolled"; readonly top: number }
  | { readonly kind: "jumped"; readonly place: Place }
  | { readonly kind: "shown"; readonly top: number };

/** How far past the view rows are drawn, in views, so a scroll finds them there. */
const AHEAD = 1;

/** How little of that may be left before the band moves on. */
const LEAST_AHEAD = 0.4;

const bandAround = (top: number, height: number): Band => ({
  from: top - AHEAD * height,
  to: top + (1 + AHEAD) * height,
});

/** Whether `band` still holds the view at `top` with enough rows around it. */
export const bandHolds = ({ band, height }: Pick<View, "band" | "height">, top: number): boolean =>
  top - LEAST_AHEAD * height >= band.from && top + (1 + LEAST_AHEAD) * height <= band.to;

/** The furthest the page scrolls into the timeline. */
export const lastTop = ({ layout, height }: Pick<View, "layout" | "height">): number =>
  Math.max(0, layout.height - height);

const movedTo = (
  view: View,
  top: number,
  { held, before }: Pick<View, "held" | "before">,
): View => {
  const reached = Math.min(lastTop(view), Math.max(0, top));

  const waits = held !== null && waitsBetween(view.layout, reached, reached + view.height);

  return {
    ...view,
    top: reached,
    moves: view.moves + 1,
    held: waits ? held : null,
    before,
    band: bandHolds(view, reached) ? view.band : bandAround(reached, view.height),
  };
};

/** How far a scroll may be from where the page was put and still be that same move. */
export const SAME_PLACE = 2;

/** The view after `event`. The first event must be `changed`, which measures the page. */
export const nextView = (view: View | null, event: ViewEvent): View | null => {
  if (event.kind === "changed") {
    const { months, tiles, width, height, top, picking, order = "newest" } = event;

    if (width <= 0) return view;

    const layout = layoutTimeline({ months, tiles, width, picking, order }, view?.layout ?? null);
    const measured = { layout, height, band: bandAround(top, height) };

    if (view === null) return { ...measured, top, moves: 0, held: null, before: null };

    const resized = view.layout.width !== width;
    const seen = anchorAt(view.layout, top, top + view.height);
    const before = resized ? (view.before ?? seen) : view.before;
    const next = { ...view, ...measured };

    if (view.held !== null) {
      return movedTo(next, topOfPlace(layout, view.held), { held: view.held, before });
    }

    // At the very top the first photos show as they arrive, so nothing is held there.
    if (top <= 0 && !picking && view.before === null)
      return movedTo(next, 0, { held: null, before: null });

    const kept =
      resized && before !== null ? topOfFirst(layout, before) : topOfAnchor(layout, seen);

    return movedTo(next, kept, { held: null, before });
  }

  if (view === null) return null;

  if (event.kind === "jumped") {
    return movedTo(view, topOfPlace(view.layout, event.place), { held: event.place, before: null });
  }

  if (event.kind === "shown") return movedTo(view, event.top, { held: null, before: null });

  const { top } = event;
  const stays = Math.abs(top - view.top) <= SAME_PLACE;
  const kept = stays || (view.held === null && view.before === null);
  const next = kept ? view : { ...view, held: null, before: null };

  return bandHolds(view, top) ? next : { ...next, band: bandAround(top, view.height) };
};
