import type { TrackId } from "@lar-media/music-core/models";
import { Play, Plus, Shuffle } from "lucide-react-native";
import { View } from "react-native";

import { PAIR_ROWS, PAIR_WIDTHS } from "@/components/browse/play-shuffle";
import type { PairWidth } from "@/components/browse/play-shuffle";
import { Button } from "@/components/ui/button";
import { usePlayerActions } from "@/player";

const usePlayList = (): ((
  trackIds: ReadonlyArray<TrackId>,
  mode: { readonly shuffle: boolean; readonly index?: number },
) => Promise<void>) => {
  const { play } = usePlayerActions();

  return async (trackIds, mode) => {
    if (trackIds.length === 0) return;

    await play(
      trackIds,
      mode.shuffle ? Math.floor(Math.random() * trackIds.length) : mode.index,
      mode.shuffle,
    );
  };
};

export interface PlayButtonsProps {
  readonly trackIds: ReadonlyArray<TrackId>;
  /** Shuffle beside Play, or Add songs for a collaborator (C11). */
  readonly second:
    | { readonly kind: "shuffle" }
    | { readonly kind: "add"; readonly onPress: () => void };
  /** While the playlist's songs are still loading: both show busy and ignore presses. */
  readonly pending?: boolean;
  readonly width?: PairWidth;
  readonly className?: string;
}

/** Play from the top, then Shuffle or Add songs. */
export function PlayButtons({
  trackIds,
  second,
  pending = false,
  width = "fill",
  className,
}: PlayButtonsProps) {
  const playList = usePlayList();
  const empty = trackIds.length === 0;

  return (
    <View className={`${PAIR_ROWS[width]} ${className ?? ""}`}>
      <Button
        label="Play"
        icon={Play}
        iconFilled
        disabled={empty && !pending}
        pending={pending}
        className={PAIR_WIDTHS[width]}
        onPress={() => void playList(trackIds, { shuffle: false, index: 0 })}
      />
      {second.kind === "shuffle" ? (
        <Button
          label="Shuffle"
          icon={Shuffle}
          variant="secondary"
          disabled={empty && !pending}
          pending={pending}
          className={PAIR_WIDTHS[width]}
          onPress={() => void playList(trackIds, { shuffle: true })}
        />
      ) : (
        <Button
          label="Add songs"
          icon={Plus}
          variant="secondary"
          pending={pending}
          className={PAIR_WIDTHS[width]}
          onPress={second.onPress}
        />
      )}
    </View>
  );
}
