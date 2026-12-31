import { describeFailure } from "@lar-media/mobile-core/failure";
import { CircleAlert } from "lucide-react-native";

import { Button } from "@/components/ui/button";
import { CalmState } from "@/components/ui/calm-state";

/** Says why what a screen shows could not be read, with another try. */
export function QueryFailure({
  title,
  error,
  retry,
}: {
  readonly title: string;
  readonly error: unknown;
  readonly retry: () => void;
}) {
  return (
    <CalmState
      icon={CircleAlert}
      title={title}
      body={describeFailure(error)}
      actions={<Button label="Try again" onPress={retry} />}
    />
  );
}
