import { useEffect, useEffectEvent } from "react";

/**
 * Waits `ms` for the answer to the move `waiting` names, null while none waits, and calls `giveUp`
 * with it once the wait runs out; a newer move, or the answer (null), ends the wait first. Only
 * `waiting` and `ms` start a wait over: `giveUp` is read as the wait runs out, so what it reads,
 * such as this device's reports or its id, may change meanwhile without moving the wait.
 */
export const useMoveWait = <Id>(
  waiting: Id | null,
  ms: number,
  giveUp: (move: Id) => void,
): void => {
  const ranOut = useEffectEvent(giveUp);

  useEffect(() => {
    if (waiting === null) return undefined;

    const timer = setTimeout(() => {
      ranOut(waiting);
    }, ms);

    return () => {
      clearTimeout(timer);
    };
  }, [waiting, ms]);
};
