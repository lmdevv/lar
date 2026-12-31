import { describeFailure } from "@lar-media/mobile-core/failure";
import type { ErrorBoundaryProps } from "expo-router";
import { CircleAlert } from "lucide-react-native";

import { Button } from "@/components/ui/button";
import { CalmState } from "@/components/ui/calm-state";
import { Screen } from "@/components/ui/screen";

/** What the signed-in app shows in place of a screen that threw. */
export function AppFailure({ error, retry }: ErrorBoundaryProps) {
  return (
    <Screen>
      <CalmState
        icon={CircleAlert}
        title="This screen didn’t load"
        body={describeFailure(error)}
        actions={<Button label="Try again" onPress={() => void retry()} />}
      />
    </Screen>
  );
}
