import { useEffect, useEffectEvent, useMemo, useRef } from "react";
import type { MouseEvent } from "react";

/** How long a touch holds before it selects a photo. */
const LONG_PRESS_MS = 450;

/** How far a touch may drift and still be a press. */
const PRESS_DRIFT = 10;

/** How long after a scroll a touch only stops it, and picks and opens nothing. */
const SCROLL_REST_MS = 100;

/** What a pointer is doing to the photos. */
interface Pointer {
  /**
   * The id of the photo it went down on, null for anywhere else and once it can't pick that photo;
   * undefined before any press.
   */
  on: string | null | undefined;
  x: number;
  y: number;
  /** Whether it is a finger, whose scrolls start as presses. */
  touching: boolean;
  /** Until it is a long press. */
  timer: number;
  /** Whether it was one, so lifting the finger is not a tap. */
  held: boolean;
  /** When the person last scrolled the page. */
  scrolledAt: number;
}

/** What the timeline asks about presses, and tells them. */
interface Press {
  /**
   * Whether a click is on the photo its press began on. It is not when the photos moved under the
   * finger, nor when a long press took it already.
   */
  readonly isOn: (id: string, event: MouseEvent) => boolean;
  /** Whether the press was a long one. */
  readonly isLong: () => boolean;
  /** Hears that the person scrolled the page, so a finger on it presses nothing. */
  readonly scrolled: () => void;
}

/** The id of the photo an element is part of: the photo itself or its check. */
const photoOf = (element: EventTarget | null): string | null =>
  element instanceof Element
    ? (element.closest("[role=gridcell]")?.querySelector<HTMLElement>("[data-tile]")?.dataset[
        "tile"
      ] ?? null)
    : null;

/**
 * Follows what a mouse or finger presses, and hears a long press on a photo.
 *
 * @param onLongPress - Called with the photo's id.
 */
export const usePress = (onLongPress: (id: string) => void): Press => {
  const pointer = useRef<Pointer>({
    on: undefined,
    x: 0,
    y: 0,
    touching: false,
    timer: 0,
    held: false,
    scrolledAt: Number.NEGATIVE_INFINITY,
  });

  const pressLong = useEffectEvent(onLongPress);

  useEffect(() => {
    const { current } = pointer;
    const cancel = () => window.clearTimeout(current.timer);

    const onDown = (event: PointerEvent) => {
      cancel();

      // With a second finger down, the first one is no longer on its way to pick a photo.
      if (!event.isPrimary) {
        current.on = null;

        return;
      }

      const id = photoOf(event.target);

      current.on = id;
      current.x = event.clientX;
      current.y = event.clientY;
      current.held = false;
      current.touching = event.pointerType === "touch";

      if (!current.touching) return;

      // A touch that stops a scroll does only that.
      if (performance.now() - current.scrolledAt < SCROLL_REST_MS) current.on = null;

      if (id === null || current.on === null) return;

      current.timer = window.setTimeout(() => {
        // The photos may have moved from under the finger since.
        if (photoOf(document.elementFromPoint(current.x, current.y)) !== id) return;

        current.held = true;
        pressLong(id);
      }, LONG_PRESS_MS);
    };

    const onMove = (event: PointerEvent) => {
      if (Math.hypot(event.clientX - current.x, event.clientY - current.y) > PRESS_DRIFT) cancel();
    };

    window.addEventListener("pointerdown", onDown, { capture: true, passive: true });
    window.addEventListener("pointermove", onMove, { passive: true });
    window.addEventListener("pointerup", cancel);
    window.addEventListener("pointercancel", cancel);

    return () => {
      cancel();
      window.removeEventListener("pointerdown", onDown, { capture: true });
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", cancel);
      window.removeEventListener("pointercancel", cancel);
    };
  }, []);

  return useMemo(
    () => ({
      isOn: (id, event) => {
        const { on, held } = pointer.current;

        // A key and a screen reader click without a press.
        return event.detail === 0 || on === undefined || (!held && on === id);
      },
      isLong: () => pointer.current.held,
      scrolled: () => {
        const { current } = pointer;

        window.clearTimeout(current.timer);
        current.scrolledAt = performance.now();

        if (current.touching) current.on = null;
      },
    }),
    [],
  );
};
