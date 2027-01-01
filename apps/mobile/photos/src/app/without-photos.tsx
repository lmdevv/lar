import { Lock } from "lucide-react-native";

import { Button } from "@/components/ui/button";
import { CalmState } from "@/components/ui/calm-state";
import { Failure } from "@/components/ui/failure";
import { Screen } from "@/components/ui/screen";
import { nameOf } from "@/lib/me";
import { useAction } from "@/lib/use-action";
import { useMe } from "@/session/session-phase";
import { useSignOut } from "@/session/use-sign-out";
import { useQuestions } from "@/session/use-questions";
import { agreesToLeave } from "@/upload/uploads";

/**
 * The person is signed in, but with a code approved for less than photos (ADR 0032). Their own
 * password opens a session that sees them.
 */
export default function WithoutPhotos() {
  const me = useMe();
  const signOut = useSignOut();
  const leave = useAction();
  const { confirm } = useQuestions();

  const askToSignOut = () =>
    confirm(async (asked) =>
      (await agreesToLeave(asked, "Sign out?", "Sign out")) ? () => leave.run(signOut) : null,
    );

  return (
    <Screen>
      <CalmState
        icon={Lock}
        title="This sign-in can’t open photos"
        body={`Sign in as ${nameOf(me)} with the password to see them.`}
        actions={
          <Button
            label="Sign in with password"
            pending={leave.pending ? "Signing out…" : null}
            onPress={() => void askToSignOut()}
          />
        }
      />
      <Failure message={leave.failure} />
    </Screen>
  );
}
