import { boxIn } from "@lar-media/photos-core/frame";
import type { Size } from "@lar-media/photos-core/frame";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import type { PointerEvent } from "react";

import { CLOSER, WHOLE, closest, settled, zoomTo } from "./zoom";
import type { Point, Zoom } from "./zoom";

/** Which way a person goes from a photo. */
export type Way = "before" | "after";

/** How far a finger moves before it is a drag, and no tap. */
const DRIFT = 8;

/** How long two taps may be apart to be a double tap. */
const DOUBLE_TAP_MS = 300;

/** The share of the frame a photo is dragged, or the pixels per millisecond, that turn to the next. */
const TURN_SHARE = 0.22;

const TURN_SPEED = 0.4;

/** How far down a photo is dragged to close the viewer. */
const CLOSE_DRAG = 110;

/** How much of a drag past the first or last photo follows the finger. */
const PAST_END = 0.25;

/** How long a photo takes to slide into place, as the stage's transition does. */
export const SLIDE_MS = 220;

/** The space between two photos while one slides to the other. */
export const BETWEEN = 24;

const NO_FRAME: Size = { width: 0, height: 0 };

/** How far the photo on the stage is pulled off its place. */
interface Pull extends Point {
  /** Whether it is sliding on by itself. */
  readonly sliding: boolean;
}

const AT_REST: Pull = { x: 0, y: 0, sliding: false };

/** The fingers on the stage, and where they and the photo were when the last one came or went. */
interface Hold {
  readonly points: Map<number, Point>;
  /** Whether they came down on a button, which takes a press that is no drag. */
  onButton: boolean;
  from: Point;
  spread: number;
  zoom: Zoom;
  /** What the drag does, once it has moved: slides sideways, or pulls the photo down. */
  axis: "x" | "y" | null;
  moved: boolean;
  /** Where one finger was last, and how fast it moves sideways. */
  last: Point & { readonly at: number };
  speed: number;
  tappedAt: number;
}

/**
 * All a person does to one photo while it is on the stage: how it is drawn, and the fingers and the
 * slide that draw it so. The stage has one, thrown away as soon as another photo takes its place, so
 * nothing done to one photo is ever done to another, nor to the same one when it is back.
 */
interface Handled {
  readonly photo: string;
  readonly zoom: Zoom;
  readonly pull: Pull;
  /** The way it slides out, for the photo that way to take the stage. */
  readonly turning: Way | null;
  readonly hold: Hold;
}

const untouched = (photo: string): Handled => ({
  photo,
  zoom: WHOLE,
  pull: AT_REST,
  turning: null,
  hold: {
    points: new Map(),
    onButton: false,
    from: { x: 0, y: 0 },
    spread: 0,
    zoom: WHOLE,
    axis: null,
    moved: false,
    last: { x: 0, y: 0, at: 0 },
    speed: 0,
    tappedAt: 0,
  },
});

const middleOf = (points: ReadonlyArray<Point>): Point => ({
  x: points.reduce((sum, { x }) => sum + x, 0) / Math.max(1, points.length),
  y: points.reduce((sum, { y }) => sum + y, 0) / Math.max(1, points.length),
});

const spreadOf = ([one, other]: ReadonlyArray<Point>): number =>
  one === undefined || other === undefined ? 0 : Math.hypot(one.x - other.x, one.y - other.y);

/** Whether an element is in one that `selector` names. */
const isIn = (target: EventTarget, selector: string): boolean =>
  target instanceof Element && target.closest(selector) !== null;

/** What the stage calls when a person is done with the photo on it. */
interface StageActions {
  /** Whether there is a photo that way. */
  readonly has: (way: Way) => boolean;
  readonly onTurn: (way: Way) => void;
  readonly onClose: () => void;
  readonly onTap: (pointerType: string) => void;
}

/**
 * Follows fingers, the mouse, and the wheel over the photo on a stage: a pinch, a double tap, or the
 * wheel with Ctrl zooms into it; a swipe turns to the photo beside it; a drag down closes. Only a
 * photo shown whole is swiped; one zoomed into is moved about. A drag can start on a button of the
 * stage, which still takes a press; what is in `[data-controls]` keeps all that starts on it.
 *
 * @param photo - The id of the photo on the stage.
 * @param size - Its size in pixels, `0` by `0` for one that can't be zoomed into.
 */
export const useStage = (photo: string, size: Size, actions: StageActions) => {
  const stage = useRef<HTMLDivElement>(null);
  const [frame, setFrame] = useState(NO_FRAME);
  const [handled, setHandled] = useState(() => untouched(photo));
  let current = handled;

  if (handled.photo !== photo) {
    current = untouched(photo);
    setHandled(current);
  }

  const { pull, turning, hold: held } = current;
  const box = boxIn(frame, size);
  const most = closest(box, size);
  const zoom = settled(current.zoom, box, frame);

  /** Draws the photo another way, unless it has left the stage by now. */
  const show = (next: Partial<Pick<Handled, "zoom" | "pull" | "turning">>): void =>
    setHandled((now) =>
      now.hold === held ? { ...now, pull: AT_REST, turning: null, ...next } : now,
    );

  const zoomBy = (factor: number, from: Point = { x: 0, y: 0 }): void =>
    show({ zoom: settled(zoomTo(zoom, zoom.scale * factor, { from, most }), box, frame) });

  /** Moves a photo that is zoomed into, as far as its edges. */
  const moveBy = ({ x, y }: Point): void =>
    show({ zoom: settled({ ...zoom, x: zoom.x + x, y: zoom.y + y }, box, frame) });

  /** Zooms in at a place, or back to the whole photo. */
  const toggleZoom = (at: Point): void =>
    show({
      zoom: zoom.scale > 1 ? WHOLE : settled(zoomTo(zoom, CLOSER, { from: at, most }), box, frame),
    });

  /** Slides to the photo that way, which then takes the stage. */
  const turn = (way: Way): void => {
    const by = frame.width + BETWEEN;

    show({ pull: { x: way === "before" ? by : -by, y: 0, sliding: true }, turning: way });
  };

  const arrive = (way: Way): void => {
    // The photo that way can be gone by now, with none after it.
    if (actions.has(way)) actions.onTurn(way);
    else show({ pull: { x: 0, y: 0, sliding: true } });
  };

  const comeToRest = useEffectEvent(() => {
    if (turning === null) show({ pull: AT_REST });
    else arrive(turning);
  });

  useEffect(() => {
    if (!pull.sliding) return undefined;

    const timer = setTimeout(() => comeToRest(), SLIDE_MS);

    return () => clearTimeout(timer);
  }, [pull]);

  useLayoutEffect(() => {
    const { current: element } = stage;

    if (element === null) return undefined;

    const measure = (): void => {
      const { clientWidth: width, clientHeight: height } = element;

      setFrame((last) =>
        last.width === width && last.height === height ? last : { width, height },
      );
    };

    measure();

    const observer = new ResizeObserver(measure);

    observer.observe(element);

    return () => observer.disconnect();
  }, []);

  /** A place on the screen, from the middle of the frame. */
  const placeOf = ({ clientX, clientY }: { clientX: number; clientY: number }): Point => {
    const area = stage.current?.getBoundingClientRect();

    return area === undefined
      ? { x: 0, y: 0 }
      : { x: clientX - area.left - area.width / 2, y: clientY - area.top - area.height / 2 };
  };

  /** Starts the drag or pinch anew from where the fingers and the photo are now. */
  const grip = (): void => {
    const points = [...held.points.values()];

    held.from = middleOf(points);
    held.spread = spreadOf(points);
    held.zoom = zoom;
    held.axis = null;
  };

  const onPointerDown = (event: PointerEvent): void => {
    const isOther = event.pointerType === "mouse" && event.button !== 0;

    if (turning !== null || isOther || isIn(event.target, "[data-controls]")) return;

    const at = placeOf(event);

    if (held.points.size === 0) {
      held.moved = false;
      held.onButton = isIn(event.target, "button");
    }

    held.points.set(event.pointerId, at);
    held.last = { ...at, at: event.timeStamp };
    held.speed = 0;

    // The click goes to whoever has the pointer, so a button keeps it until it is dragged.
    if (!held.onButton) event.currentTarget.setPointerCapture(event.pointerId);

    grip();
  };

  /** Ends the drag: on to the next photo, out of the viewer, or back into place. */
  const release = (): void => {
    const { axis, speed } = held;
    const way: Way = pull.x > 0 ? "before" : "after";
    const flung = Math.abs(speed) > TURN_SPEED && Math.sign(speed) === Math.sign(pull.x);
    const far = Math.abs(pull.x) > frame.width * TURN_SHARE;

    if (axis === "y" && pull.y > CLOSE_DRAG) actions.onClose();
    else if (axis === "x" && (far || flung) && actions.has(way)) turn(way);
    else if (pull !== AT_REST) show({ pull: { x: 0, y: 0, sliding: true } });
  };

  const onPointerMove = (event: PointerEvent): void => {
    if (!held.points.has(event.pointerId)) return;

    // The mouse was let go outside the window, which tells no one.
    if (event.pointerType === "mouse" && event.buttons === 0) {
      held.points.delete(event.pointerId);
      release();

      return;
    }

    const at = placeOf(event);

    held.points.set(event.pointerId, at);

    const points = [...held.points.values()];
    const middle = middleOf(points);
    const x = middle.x - held.from.x;
    const y = middle.y - held.from.y;

    const drags = event.pointerType !== "mouse" || zoom.scale > 1;

    if (Math.hypot(x, y) > DRIFT && !held.moved) {
      held.moved = true;

      if (drags) event.currentTarget.setPointerCapture(event.pointerId);
    }

    if (points.length > 1) {
      held.moved = true;

      if (box.width === 0) return;

      const scale = held.zoom.scale * (spreadOf(points) / Math.max(1, held.spread));

      show({
        zoom: settled(zoomTo(held.zoom, scale, { from: held.from, to: middle, most }), box, frame),
      });

      return;
    }

    const elapsed = event.timeStamp - held.last.at;

    if (elapsed > 0) {
      held.speed = (at.x - held.last.x) / elapsed;
      held.last = { ...at, at: event.timeStamp };
    }

    if (zoom.scale > 1) {
      show({
        zoom: settled({ ...held.zoom, x: held.zoom.x + x, y: held.zoom.y + y }, box, frame),
      });

      return;
    }

    if (!held.moved || !drags) return;

    held.axis ??= Math.abs(x) >= Math.abs(y) ? "x" : "y";

    if (held.axis === "y") show({ pull: { x: 0, y: Math.max(0, y), sliding: false } });
    else {
      const follows = actions.has(x > 0 ? "before" : "after") ? 1 : PAST_END;

      show({ pull: { x: x * follows, y: 0, sliding: false } });
    }
  };

  const onPointerUp = useEffectEvent((event: globalThis.PointerEvent): void => {
    if (!held.points.delete(event.pointerId)) return;

    if (held.points.size > 0) {
      grip();

      return;
    }

    if (event.type === "pointercancel" || held.moved) {
      release();

      return;
    }

    if (held.onButton) return;

    const twice = event.timeStamp - held.tappedAt < DOUBLE_TAP_MS;

    held.tappedAt = twice ? 0 : event.timeStamp;

    if (twice && box.width > 0) toggleZoom(placeOf(event));

    actions.onTap(event.pointerType);
  });

  // A finger or the mouse can come off the photo, as one that came down on a button of the stage
  // does, and its drag ends there all the same.
  useEffect(() => {
    const leaving = new AbortController();
    const { signal } = leaving;

    window.addEventListener("pointerup", (event) => onPointerUp(event), { signal });
    window.addEventListener("pointercancel", (event) => onPointerUp(event), { signal });

    return () => leaving.abort();
  }, []);

  const onWheel = useEffectEvent((event: WheelEvent) => {
    event.preventDefault();

    if (box.width === 0) return;

    if (event.ctrlKey) zoomBy(Math.exp(-event.deltaY / 100), placeOf(event));
    else if (zoom.scale > 1) moveBy({ x: -event.deltaX, y: -event.deltaY });
  });

  // React hears the wheel passively, which could not keep the browser from zooming the page.
  useEffect(() => {
    const { current: element } = stage;
    const listen = (event: WheelEvent): void => onWheel(event);

    element?.addEventListener("wheel", listen, { passive: false });

    return () => element?.removeEventListener("wheel", listen);
  }, []);

  return {
    stage,
    frame,
    zoom,
    pull,
    /** Whether the photo is alone in its place: not held off it, nor sliding there or away. */
    atRest: pull === AT_REST,
    zoomBy,
    moveBy,
    handlers: {
      onPointerDown,
      onPointerMove,
    },
  };
};
