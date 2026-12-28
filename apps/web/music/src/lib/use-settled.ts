import { useEffect, useState } from "react";

/** Past a "/" typed straight into. */
const SETTLED_MS = 250;

/**
 * Whether the component has stayed on screen for `SETTLED_MS`. What can wait asks for its data only
 * then: the backend answers what a page asks for at once together, so asking sooner would hold back
 * what the listener came for.
 */
export const useSettled = (): boolean => {
  const [settled, setSettled] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(true), SETTLED_MS);

    return () => window.clearTimeout(timer);
  }, []);

  return settled;
};
