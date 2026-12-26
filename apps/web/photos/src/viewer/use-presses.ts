import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { RefObject } from "react";

import { pressRule } from "./press-rule";
import type { Aim, By } from "./press-rule";

/**
 * The photo that is at rest on the screen, whole in its place and alone; null while one moves, comes
 * in, or leaves, and undefined while the viewer is away.
 */
export type AtRest = string | null | undefined;

/** The keys that go through however the photo moves: out of the viewer, and from button to button. */
const ALWAYS = new Set(["Escape", "Tab"]);

/** The keys that press the button with the focus. */
const PRESSING: ReadonlyMap<string, Exclude<By, "pointer">> = new Map([
  ["Enter", "Enter"],
  [" ", "Space"],
]);

const swallow = (event: Event): void => {
  event.preventDefault();
  event.stopImmediatePropagation();
};

/**
 * What a press on `target` is on. The ways on from a photo are the same whichever is open, and so
 * are the controls of one film whatever they show. Outside the viewer each message is a thing of its
 * own, since another takes its place as it goes.
 */
const aimOf = (viewer: HTMLElement | null, atRest: AtRest, target: Element): Aim => {
  if (viewer === null || !viewer.contains(target)) {
    return target.closest("[data-sonner-toast]") ?? "the page";
  }

  if (atRest === null || atRest === undefined) return null;

  const name = target.closest("button, a")?.getAttribute("aria-label") ?? "";

  if (target.closest("[data-turn]") !== null) return name;

  return `${target.closest("[data-controls]") === null ? name : "film"} of ${atRest}`;
};

/**
 * The one way in for every press of a button or link while the viewer is there: a pointer's, a
 * key's, and a screen reader's, which comes as a click alone. A finger on the photo itself is the
 * stage's. Each press is for the photo that was at rest on the screen when it began, and goes through
 * only if it ends on the same control with that photo still at rest ({@link pressRule}).
 * Shortcuts do nothing while no photo is at rest.
 *
 * @returns Where the open photo says whether it is at rest.
 */
export const usePresses = (viewer: RefObject<HTMLElement | null>): RefObject<AtRest> => {
  const atRest = useRef<AtRest>(undefined);
  const [rule] = useState(pressRule);
  /** The key that last did something, whose click comes right after. */
  const lastKey = useRef<Exclude<By, "pointer">>("Enter");

  const aimAt = (target: Element): Aim => aimOf(viewer.current, atRest.current, target);

  const onPointerDown = useEffectEvent((event: PointerEvent) => {
    const { target, clientX: x, clientY: y, timeStamp: at } = event;

    if (target instanceof Element)
      rule.down("pointer", { aim: aimAt(target), place: { x, y }, at });
  });

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const { target, timeStamp: at } = event;

    const pressing = PRESSING.get(event.key);

    if (pressing !== undefined && target instanceof Element) {
      lastKey.current = pressing;

      if (!event.repeat)
        rule.down(pressing, { aim: aimAt(target), place: { element: target }, at });
    }

    const isShortcut = event.ctrlKey || event.metaKey || event.altKey;

    if (atRest.current === null && !isShortcut && !ALWAYS.has(event.key)) swallow(event);
  });

  const onClick = useEffectEvent((event: PointerEvent) => {
    const { target, clientX: x, clientY: y, timeStamp: at } = event;

    if (!(target instanceof Element)) return;

    // The browser makes the click of a key and of a screen reader, which no pointer made.
    const isPointers = event.detail > 0 && event.pointerId !== -1;
    const place = isPointers ? { x, y } : { element: target };

    if (!rule.click(isPointers ? "pointer" : lastKey.current, { aim: aimAt(target), place, at })) {
      swallow(event);
    }
  });

  useEffect(() => {
    const leaving = new AbortController();
    // On the window, which hears a press before anything on the page does.
    const options = { capture: true, signal: leaving.signal };

    window.addEventListener("pointerdown", (event) => onPointerDown(event), options);
    window.addEventListener("keydown", (event) => onKeyDown(event), options);
    window.addEventListener("click", (event) => onClick(event), options);
    window.addEventListener(
      "keyup",
      ({ key }) => {
        const pressing = PRESSING.get(key);

        if (pressing === undefined) return;

        lastKey.current = pressing;
        // Space clicks as it comes up, right after this.
        setTimeout(() => rule.up(pressing));
      },
      options,
    );
    // Another window has the rest of the keys that were down.
    window.addEventListener(
      "blur",
      ({ target }) => {
        if (target !== window) return;

        for (const key of PRESSING.values()) rule.up(key);
      },
      options,
    );

    return () => leaving.abort();
  }, [rule]);

  return atRest;
};
