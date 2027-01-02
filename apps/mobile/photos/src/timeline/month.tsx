import { monthTitle } from "@lar-media/photos-core/dates";
import type { Tile } from "@lar-media/photos-core/tile";
import { memo } from "react";
import { StyleSheet, View } from "react-native";

import { Text } from "@/components/ui/text";
import { useThemeColor } from "@/lib/theme-color";

import type { Gate } from "./gate";
import { GAP, cornerOf, sideOf, stepOf } from "./grid";
import type { GridMonth, Run, Ruling } from "./grid";
import { PhotoTile } from "./photo-tile";

/** The room for a month's name at the usual text size, and what of it the name takes. */
const HEADING = 52;

const HEADING_LINE = 28;

/** How much larger a month's name gets with the text size: the longest still fits any phone. */
const LARGEST = 1.6;

/** The room for a month's name at a text size. */
export const headingAt = (fontScale: number): number =>
  Math.round(HEADING + HEADING_LINE * (Math.min(LARGEST, Math.max(1, fontScale)) - 1));

const styles = StyleSheet.create({
  month: { position: "absolute", left: 0, right: 0 },
  ground: { position: "absolute", left: 0 },
});

/**
 * The squares of a month's photos, drawn as one view however many there are. They stand far past
 * what is on the screen, so a scroll that outruns the photos goes over squares and never over
 * nothing.
 */
function Squares({
  count,
  top,
  ruling,
}: {
  readonly count: number;
  readonly top: number;
  readonly ruling: Ruling;
}) {
  const surface = useThemeColor("--color-surface");
  const line = useThemeColor("--color-bg");
  const side = sideOf(ruling);
  const step = stepOf(ruling);
  const rows = Math.ceil(count / ruling.columns);

  if (count === 0) return null;

  return (
    <View
      style={[
        styles.ground,
        {
          top,
          width: Math.min(count, ruling.columns) * step - GAP,
          height: rows * step - GAP,
          backgroundColor: surface,
          backgroundImage: `linear-gradient(to right, transparent ${side}px, ${line} ${side}px), linear-gradient(to bottom, transparent ${side}px, ${line} ${side}px)`,
          backgroundSize: `${step}px ${step}px`,
        },
      ]}
    />
  );
}

/**
 * A month: its name, a square for each photo it has, and those from `start` to `end` that are
 * loaded. The ones from `seenFrom` to `seenTo` are on the screen, so their pictures come first.
 */
export const Month = memo(function Month({
  block,
  ruling,
  start,
  end,
  seenFrom,
  seenTo,
  gate,
  onOpen,
}: {
  readonly block: GridMonth;
  readonly ruling: Ruling;
  readonly seenFrom: number;
  readonly seenTo: number;
  readonly gate: Gate;
  readonly onOpen: (tile: Tile) => void;
} & Run) {
  const { columns, heading } = ruling;
  const side = sideOf(ruling);
  const whole = Math.floor(block.count / columns) * columns;

  return (
    <View style={[styles.month, { top: block.top, height: block.height }]}>
      <View className="justify-end px-4 pb-2" style={{ height: heading }}>
        <Text
          variant="heading"
          accessibilityRole="header"
          maxFontSizeMultiplier={LARGEST}
          numberOfLines={1}
        >
          {monthTitle(block.month)}
        </Text>
      </View>
      <Squares count={whole} top={heading} ruling={ruling} />
      <Squares count={block.count - whole} top={cornerOf(whole, ruling).top} ruling={ruling} />
      {block.tiles.slice(start, end).map((tile, at) => (
        <PhotoTile
          key={tile.id}
          tile={tile}
          {...cornerOf(start + at, ruling)}
          side={side}
          isFirst={start + at >= seenFrom && start + at < seenTo}
          gate={gate}
          onOpen={onOpen}
        />
      ))}
    </View>
  );
});
