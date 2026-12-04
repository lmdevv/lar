import { useMemo } from "react";
import { View } from "react-native";
import Svg, { Path, Rect } from "react-native-svg";

import { qrSquares } from "./qr";

/** Props for `QrCode`. */
export interface QrCodeProps {
  readonly value: string;
  /** What VoiceOver reads for the code. */
  readonly label: string;
  /** The side in points. */
  readonly size: number;
  /** The dark modules' colour, black unless the app draws the code in its own colours. */
  readonly ink?: string;
  /** The light modules' and quiet zone's colour, white by default. */
  readonly paper?: string;
}

/** A QR code for `value` that a phone's camera reads off the screen (`qrSquares`). */
export function QrCode({ value, label, size, ink = "black", paper = "white" }: QrCodeProps) {
  const squares = useMemo(() => qrSquares(value), [value]);
  const side = String(squares.size);

  return (
    <View
      style={{ width: size, height: size }}
      accessible
      accessibilityRole="image"
      accessibilityLabel={label}
    >
      <Svg viewBox={`0 0 ${side} ${side}`} width="100%" height="100%">
        <Rect width={squares.size} height={squares.size} fill={paper} />
        <Path d={squares.path} fill={ink} />
      </Svg>
    </View>
  );
}
