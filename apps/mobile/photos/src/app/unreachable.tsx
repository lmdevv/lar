import { displayHost } from "@lar-media/mobile-core/server";
import { CircleAlert, WifiOff } from "lucide-react-native";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { CalmState } from "@/components/ui/calm-state";
import { Screen } from "@/components/ui/screen";
import type { Unreadable } from "@/lib/session-phase";
import { useConnection, useConnectionControls } from "@/session/connection";
import { useSessionPhase } from "@/session/session-phase";
import { useQuestions } from "@/session/use-questions";
import { agreesToLeave } from "@/upload/uploads";

/** How long Try again shows it is trying before the server counts as silent again. */
const TRYING_MS = 8000;

/** Whether the try numbered `attempt`, 0 for none yet, still runs. */
const useTrying = (attempt: number): boolean => {
  const [ended, setEnded] = useState(0);

  useEffect(() => {
    if (attempt === 0) return undefined;

    const timer = setTimeout(() => setEnded(attempt), TRYING_MS);

    return () => clearTimeout(timer);
  }, [attempt]);

  return attempt !== ended;
};

/** The server answered with a signed-in person this app can't read. */
function UnreadablePerson({
  unreadable,
  otherServer,
}: {
  readonly unreadable: Unreadable;
  readonly otherServer: ReactNode;
}) {
  return (
    <CalmState
      icon={CircleAlert}
      title="Couldn’t load your account"
      body={unreadable.line}
      actions={
        <>
          <Button label="Try again" onPress={unreadable.retry} />
          {otherServer}
        </>
      }
    />
  );
}

function OutOfReach({ otherServer }: { readonly otherServer: ReactNode }) {
  const { mediaUrl, reconnect } = useConnection();
  const { attempt } = useConnectionControls();
  const trying = useTrying(attempt);

  return (
    <CalmState
      icon={WifiOff}
      title="Can’t reach the server"
      body={`Make sure ${displayHost(mediaUrl)} is running and this device is online.`}
      actions={
        <>
          <Button label="Try again" pending={trying ? "Trying…" : null} onPress={reconnect} />
          {otherServer}
        </>
      }
    />
  );
}

/** The remembered server never answered this launch, or its answer can't be read. */
export default function Unreachable() {
  const phase = useSessionPhase();
  const { mediaUrl, disconnect } = useConnection();
  // Asked here, as the person still wants to leave when the server answers so that it can't be read.
  const { confirm } = useQuestions();

  const leave = () =>
    confirm(async (asked) =>
      (await agreesToLeave(asked, `Leave ${displayHost(mediaUrl)}?`, "Leave")) ? disconnect : null,
    );

  const otherServer = (
    <Button label="Use a different server" variant="secondary" onPress={() => void leave()} />
  );

  return (
    <Screen>
      {phase.kind === "unreachable" && phase.unreadable !== undefined ? (
        <UnreadablePerson unreadable={phase.unreadable} otherServer={otherServer} />
      ) : (
        <OutOfReach otherServer={otherServer} />
      )}
    </Screen>
  );
}
