import type { Size } from "@lar-media/photos-core/frame";
import { isOverlayOpen, unlessYielding } from "@lar-media/ui/lib/focus-policy";
import { useEffect, useEffectEvent } from "react";

import type { Way } from "./use-stage";
import type { Point, Zoom } from "./zoom";

/** How much a key zooms by. */
const KEY_ZOOM = 1.5;

/** The share of the frame an arrow moves a photo that is zoomed into. */
const KEY_MOVE = 0.2;

interface ViewerKeys {
  /** Whether the viewer is open, and not on its way out. */
  readonly open: boolean;
  readonly frame: Size;
  readonly zoom: Zoom;
  /** Whether the details are open. */
  readonly informed: boolean;
  readonly onInform: (informed: boolean) => void;
  readonly turnTo: (way: Way) => void;
  readonly moveBy: (by: Point) => void;
  readonly zoomBy: (factor: number) => void;
}

/** What the arrows do: move a photo that is zoomed into, and turn one that is shown whole. */
const arrowsOf = ({ frame, zoom, turnTo, moveBy }: ViewerKeys): ReadonlyMap<string, () => void> => {
  if (zoom.scale === 1) {
    return new Map([
      ["ArrowLeft", () => turnTo("before")],
      ["ArrowRight", () => turnTo("after")],
    ]);
  }

  const [x, y] = [frame.width * KEY_MOVE, frame.height * KEY_MOVE];

  return new Map([
    ["ArrowLeft", () => moveBy({ x, y: 0 })],
    ["ArrowRight", () => moveBy({ x: -x, y: 0 })],
    ["ArrowUp", () => moveBy({ x: 0, y })],
    ["ArrowDown", () => moveBy({ x: 0, y: -y })],
  ]);
};

/** The viewer's keys: the arrows, `+` and `-` to zoom, `i` for the details, and Escape out of them. */
export const useViewerKeys = (keys: ViewerKeys): void => {
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const { open, informed, onInform, zoomBy } = keys;

    if (!open || event.ctrlKey || event.metaKey || event.altKey) return;

    // Kept from the dialog, which closes on it: Escape closes the details first, and one that is
    // held closes one thing. A menu or dialog over the viewer closes before either.
    if (event.key === "Escape" && (informed || event.repeat) && !isOverlayOpen()) {
      event.stopPropagation();

      if (!event.repeat) onInform(false);

      return;
    }

    const press = new Map([
      ...arrowsOf(keys),
      ["i", () => onInform(!informed)],
      ["+", () => zoomBy(KEY_ZOOM)],
      ["=", () => zoomBy(KEY_ZOOM)],
      ["-", () => zoomBy(1 / KEY_ZOOM)],
    ]).get(event.key.length === 1 ? event.key.toLowerCase() : event.key);

    if (press !== undefined) unlessYielding(press)(event);
  });

  useEffect(() => {
    const listen = (event: KeyboardEvent): void => onKeyDown(event);

    // Heard on the way down, since a dialog's popup keeps the arrow keys pressed in it from the page.
    document.addEventListener("keydown", listen, { capture: true });

    return () => document.removeEventListener("keydown", listen, { capture: true });
  }, []);
};
