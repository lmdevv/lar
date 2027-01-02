import type { ReactNode } from "react";
import { View } from "react-native";
import Svg, { Circle } from "react-native-svg";

import { useThemeColor } from "@/lib/theme-color";

const SIZE = 26;

const LINE = 2.5;

const RADIUS = (SIZE - LINE) / 2;

const AROUND = 2 * Math.PI * RADIUS;

/** A ring around `children` that fills with `share`, from 0 to 1. It moves only as that grows. */
export function ProgressRing({
  share,
  children,
}: {
  readonly share: number;
  readonly children: ReactNode;
}) {
  const line = useThemeColor("--color-accent-text");
  const ring = { cx: SIZE / 2, cy: SIZE / 2, r: RADIUS, strokeWidth: LINE, fill: "none" };

  return (
    <View style={{ width: SIZE, height: SIZE }} className="items-center justify-center">
      <View className="absolute inset-0">
        <Svg width={SIZE} height={SIZE}>
          <Circle {...ring} stroke={line} strokeOpacity={0.3} />
          <Circle
            {...ring}
            stroke={line}
            strokeLinecap="round"
            strokeDasharray={AROUND}
            strokeDashoffset={AROUND * (1 - share)}
            // It begins at the top.
            transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`}
          />
        </Svg>
      </View>
      {children}
    </View>
  );
}
