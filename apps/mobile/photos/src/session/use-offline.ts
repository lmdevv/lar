import { usePlatform } from "@lar-media/sdk/react";
import { useEffect, useState } from "react";

/** How long the server is out of reach before a screen says so; a blip passes unsaid. */
const BLIP_MS = 2000;

/** Whether the server has been out of reach for a while. A screen then shows what it last had. */
export const useOffline = (): boolean => {
  const platform = usePlatform();
  const [isConnected, setIsConnected] = useState(true);
  const [isOffline, setIsOffline] = useState(false);

  useEffect(() => {
    const stop = platform.onConnection(({ connected }) => setIsConnected(connected));

    return () => void stop();
  }, [platform]);

  useEffect(() => {
    if (isConnected) return undefined;

    const timer = setTimeout(() => setIsOffline(true), BLIP_MS);

    return () => {
      clearTimeout(timer);
      setIsOffline(false);
    };
  }, [isConnected]);

  return isOffline;
};
