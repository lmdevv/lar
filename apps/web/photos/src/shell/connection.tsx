import { usePlatform } from "@lar-media/sdk/react";
import { CloudOffIcon } from "lucide-react";
import { useEffect, useState } from "react";

/** How long the server is out of reach before the page says so; a blip passes unsaid. */
const BLIP_MS = 2000;

/** Whether the server has been out of reach for a while. The page then shows what it last had. */
const useOffline = (): boolean => {
  const platform = usePlatform();
  const [connected, setConnected] = useState(true);
  const [offline, setOffline] = useState(false);

  useEffect(() => {
    const stop = platform.onConnection((state) => setConnected(state.connected));

    return () => void stop();
  }, [platform]);

  useEffect(() => {
    if (connected) return undefined;

    const timer = setTimeout(() => setOffline(true), BLIP_MS);

    return () => {
      clearTimeout(timer);
      setOffline(false);
    };
  }, [connected]);

  return offline;
};

/** Says in a bar at the top that the server is out of reach, and nothing while it is not. */
export function ConnectionSign() {
  const offline = useOffline();

  return (
    <span role="status" className="flex items-center text-text-muted">
      {offline ? (
        <span title="Reconnecting" className="motion-safe:animate-pulse">
          <CloudOffIcon className="size-5" strokeWidth={1.75} aria-hidden />
          <span className="sr-only">Reconnecting</span>
        </span>
      ) : null}
    </span>
  );
}
