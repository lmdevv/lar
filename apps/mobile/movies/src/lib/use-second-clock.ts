import { useEffect, useState } from "react";

/** The time now, read again every second while `active`, for a countdown on screen. */
export const useSecondClock = (active: boolean): number => {
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    if (!active) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);

    return () => clearInterval(timer);
  }, [active]);

  return now;
};
