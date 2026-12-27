import { useEffect, useEffectEvent, useRef, useState } from "react";

/** How long the mouse rests before the controls leave the photo to itself. */
const REST_MS = 3000;

/**
 * Whether the controls over a photo are out of the way: once the mouse rests, until it moves, or its
 * button or a key is pressed, and with a tap of a finger, until the next one.
 *
 * @param held - Keeps the controls where they are, as while a panel of theirs is open.
 */
export const useQuiet = (held: boolean) => {
  const [quiet, setQuiet] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const rest = useEffectEvent(() => setQuiet(!held));

  const wake = useEffectEvent(() => {
    setQuiet(false);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => rest(), REST_MS);
  });

  useEffect(() => {
    const onKey = (): void => wake();

    const onMouse = (event: PointerEvent): void => {
      if (event.pointerType === "mouse") wake();
    };

    document.addEventListener("keydown", onKey);
    document.addEventListener("pointermove", onMouse, { passive: true });
    document.addEventListener("pointerdown", onMouse, { passive: true });

    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointermove", onMouse);
      document.removeEventListener("pointerdown", onMouse);
      clearTimeout(timer.current);
    };
  }, []);

  return {
    quiet: quiet && !held,
    /** Hides the controls, or brings them back, for a finger. */
    toggle: () => setQuiet((last) => !last),
  };
};
