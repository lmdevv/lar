import { Play, Shuffle } from "lucide-react-native";
import { View } from "react-native";

import { Button } from "@/components/ui/button";

/**
 * Each button's width: half the row, or in an iPad header its natural width but at least
 * 160pt, so a longer label such as Add songs never truncates.
 */
export const PAIR_WIDTHS = { fill: "flex-1", natural: "min-w-ios-160" } as const;

/**
 * The pair's row. In an iPad header it wraps: in a 600pt Split View the text beside the 240pt art
 * leaves room for one button, so the second goes under the first instead of past the window.
 */
export const PAIR_ROWS = { fill: "flex-row gap-3", natural: "flex-row flex-wrap gap-3" } as const;

/** How wide a Play button and its partner are. */
export type PairWidth = keyof typeof PAIR_WIDTHS;

/** Play in order and Shuffle, side by side. */
export function PlayShuffle({
  onPlay,
  onShuffle,
  pending = false,
  overArt = false,
  width = "fill",
  className,
}: {
  readonly onPlay: () => void;
  readonly onShuffle: () => void;
  /** While the songs to play are still loading. */
  readonly pending?: boolean;
  /** True when the buttons sit over a photo or colored band, outlining Shuffle in white. */
  readonly overArt?: boolean;
  readonly width?: PairWidth;
  readonly className?: string;
}) {
  return (
    <View className={`${PAIR_ROWS[width]} ${className ?? ""}`}>
      <Button
        label="Play"
        icon={Play}
        iconFilled
        pending={pending}
        onPress={onPlay}
        className={PAIR_WIDTHS[width]}
      />
      <Button
        label="Shuffle"
        variant={overArt ? "overArt" : "secondary"}
        icon={Shuffle}
        pending={pending}
        onPress={onShuffle}
        className={PAIR_WIDTHS[width]}
      />
    </View>
  );
}
