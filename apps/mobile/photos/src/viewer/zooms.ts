import type { Size } from "@lar-media/photos-core/frame";

/** How a scroll view shows its photo: how far in, and how far it is scrolled in points. */
export interface Zoom {
  readonly scale: number;
  readonly x: number;
  readonly y: number;
}

/** A photo that is shown whole. */
export const WHOLE: Zoom = { scale: 1, x: 0, y: 0 };

/** From how far in on a photo counts as zoomed. */
const ZOOMED = 1.01;

/**
 * Names the scroll view a photo is in, at this size of the screen. At another size it is another
 * one here, as its middle is elsewhere, and nothing is zoomed in it yet.
 */
export const scrollerOf = (photo: string, width: number, height: number): string =>
  `${photo} ${width}x${height}`;

/** The size of a scroll view's screen, and how often that changed. */
export interface Sized extends Size {
  readonly turns: number;
}

/** After the screen turned or was resized. */
export const resized = ({ turns }: Sized, { width, height }: Size): Sized => ({
  width,
  height,
  turns: turns + 1,
});

/** So little that the scroll view takes it for its least zoom, which is the whole photo. */
const LESS = 0.0001;

/**
 * The zoom to give a scroll view after so many turns. It is another one each time, since only a
 * change gets to iOS, and that comes before the new size: so a zoomed photo is whole again in its
 * new place, in the same scroll view.
 */
export const wholeAfter = (turns: number): number => 1 - (turns % 2) * LESS;

/**
 * Whether what a scroll view says is of the size it has now. Words of a size before still come after
 * a turn, and the zoom in them is gone.
 *
 * @param said - The size the scroll view says it had, which iOS rounds.
 */
export const isOfNow = (now: Size, said: Size): boolean =>
  Math.abs(now.width - said.width) < 1 && Math.abs(now.height - said.height) < 1;

/** What the scroll views of the open photos last said of their zoom, each by its name. */
export interface Zooms {
  readonly subscribe: (onChange: () => void) => () => void;
  /** How one shows its photo. One that said nothing, or is gone, shows it whole. */
  readonly of: (scroller: string) => Zoom;
  /** Whether a photo is zoomed into. */
  readonly isIn: (scroller: string) => boolean;
  readonly tell: (scroller: string, zoom: Zoom) => void;
  /** Forgets one that is gone. */
  readonly forget: (scroller: string) => void;
}

/** The one place that knows whether a photo is zoomed: it has the word of iOS's scroll view only. */
export const makeZooms = (): Zooms => {
  const listeners = new Set<() => void>();
  const zooms = new Map<string, Zoom>();

  const isIn = (scroller: string): boolean => zooms.has(scroller);

  const become = (scroller: string, zoom: Zoom): void => {
    const wasIn = isIn(scroller);

    if (zoom.scale > ZOOMED) zooms.set(scroller, zoom);
    else zooms.delete(scroller);

    if (wasIn !== isIn(scroller)) for (const listener of listeners) listener();
  };

  return {
    subscribe: (onChange) => {
      const listener = (): void => onChange();

      listeners.add(listener);

      return () => void listeners.delete(listener);
    },
    of: (scroller) => zooms.get(scroller) ?? WHOLE,
    isIn,
    tell: become,
    forget: (scroller) => become(scroller, WHOLE),
  };
};
