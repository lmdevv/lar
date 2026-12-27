import { useCallback, useEffect, useRef } from "react";

/**
 * Tells an answer of the server whether what asked for it is still open, so that a late one closes
 * or clears nothing the person has gone on to. Something that is closed and opened again is another.
 *
 * @param open - Whether it is open. It counts as closed too once it is off the screen.
 * @returns Call it when asking. What it returns says, at any later time, whether it is still open.
 */
export const useOpening = (open: boolean): (() => () => boolean) => {
  const closings = useRef(0);

  useEffect(() => {
    if (!open) return undefined;

    return () => {
      closings.current += 1;
    };
  }, [open]);

  return useCallback(() => {
    const before = closings.current;

    return () => closings.current === before;
  }, []);
};
