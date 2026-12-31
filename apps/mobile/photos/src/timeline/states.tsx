import type { ListFailure } from "@lar-media/photos-core/photo-list";
import * as Linking from "expo-linking";
import { CircleAlert, CloudOff, Image, Images } from "lucide-react-native";

import { Button } from "@/components/ui/button";
import { CalmState } from "@/components/ui/calm-state";
import { Loading } from "@/components/ui/loading";
import { Screen } from "@/components/ui/screen";
import { useConnection } from "@/session/connection";
import { useOffline } from "@/session/use-offline";

import { Notice } from "./notice";

const CROWDED = "Too many photo libraries to show together";

/** The timeline of a person with no photos. */
export function NoPhotos() {
  const { mediaUrl } = useConnection();

  return (
    <Screen>
      <CalmState
        icon={Image}
        title="No photos yet"
        actions={
          <Button
            label="Add photos in your browser"
            onPress={() => void Linking.openURL(`${mediaUrl}/photos`)}
          />
        }
      />
    </Screen>
  );
}

/** The timeline until the server says what it holds. */
export function WaitingPhotos() {
  return (
    <Screen>
      <Loading />
    </Screen>
  );
}

/** The timeline of photos that could not be listed. */
export function FailedPhotos({ failure }: { readonly failure: ListFailure }) {
  return (
    <Screen>
      {failure.kind === "crowded" ? (
        <CalmState
          icon={Images}
          title={CROWDED}
          body="An admin can share fewer of them with you."
        />
      ) : (
        <CalmState
          icon={CircleAlert}
          title="Your photos didn’t load"
          body={failure.message}
          actions={<Button label="Try again" onPress={failure.retry} />}
        />
      )}
    </Screen>
  );
}

/** Says over the grid why it is not all there or not up to date. */
export function GridTrouble({ failure }: { readonly failure: ListFailure | null }) {
  const isOffline = useOffline();

  if (isOffline) return <Notice icon={CloudOff} text="Reconnecting" />;

  if (failure === null) return null;

  return failure.kind === "crowded" ? (
    <Notice text={CROWDED} />
  ) : (
    <Notice
      text="Some photos didn’t load"
      action={{ label: "Try again", onPress: failure.retry }}
    />
  );
}
