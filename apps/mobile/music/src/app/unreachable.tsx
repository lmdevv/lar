import { usePlatform } from "@media/sdk/react";
import { CircleAlert, Wifi } from "lucide-react-native";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Page } from "@/components/ui/page";
import { useQueryState } from "@/lib/platform";
import { displayHost } from "@/lib/server";
import { useConnection, useConnectionControls } from "@/session/connection";
import { useSessionPhase } from "@/session/session-phase";

/** How long Try again shows it is trying before the server counts as silent again (G05). */
const TRYING_MS = 8000;

const useTrying = (attempt: number): boolean => {
  const [waited, setWaited] = useState(0);

  useEffect(() => {
    if (attempt === 0) return undefined;

    const timer = setTimeout(() => setWaited(attempt), TRYING_MS);

    return () => clearTimeout(timer);
  }, [attempt]);

  return attempt > 0 && waited !== attempt;
};

/**
 * The server answered with a signed-in person this app can't read. Try again asks for them again
 * on the same connection, so the server's release read after that answer decides the next line.
 */
function UnreadablePerson({ line }: { readonly line: string }) {
  const { disconnect } = useConnection();
  const person = useQueryState(usePlatform().core.auth.sessions.current, {});

  return (
    <Page title="Connection" bottom="plain" onBack={null}>
      <EmptyState
        icon={CircleAlert}
        title={"Couldn’t load\nyour account."}
        body={line}
        primary={
          <Button
            label="Try again"
            pendingLabel="Trying…"
            pending={person.status !== "error"}
            onPress={() => {
              if (person.status === "error") person.retry();
            }}
          />
        }
        secondary={<Button label="Server address" variant="secondary" onPress={disconnect} />}
      />
    </Page>
  );
}

export default function Unreachable() {
  const phase = useSessionPhase();

  return phase.kind === "unreachable" && phase.unreadable !== undefined ? (
    <UnreadablePerson line={phase.unreadable} />
  ) : (
    <OutOfReach />
  );
}

function OutOfReach() {
  const { mediaUrl, reconnect, disconnect } = useConnection();
  const { attempt } = useConnectionControls();
  const trying = useTrying(attempt);

  return (
    <Page title="Connection" bottom="plain" onBack={null}>
      <EmptyState
        icon={Wifi}
        title={"Your server\nis out of reach."}
        body={`Check your connection and make sure\n${displayHost(mediaUrl)} is running.`}
        primary={
          <Button
            label="Try again"
            pendingLabel="Trying…"
            pending={trying}
            onPress={() => reconnect("unreachable")}
          />
        }
        secondary={<Button label="Server address" variant="secondary" onPress={disconnect} />}
      />
    </Page>
  );
}
