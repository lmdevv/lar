/**
 * Crisp 24x24 vector glyphs for 10-foot Apple TV controls, navigation, and media actions.
 */
import type { ReactNode } from "react";
import Svg, { Circle, Path, Rect } from "react-native-svg";

/** Supported vector icon identifiers for Lar TV surfaces. */
export type TvIconName =
  | "play"
  | "pause"
  | "skip-back"
  | "skip-forward"
  | "shuffle"
  | "repeat"
  | "repeat-1"
  | "plus"
  | "check"
  | "info"
  | "restart"
  | "search"
  | "lock"
  | "lyrics"
  | "queue"
  | "music"
  | "log-out"
  | "server"
  | "sliders"
  | "phone"
  | "key"
  | "backspace";

/** Props for `TvIcon`. */
export interface TvIconProps {
  readonly name: TvIconName;
  readonly color: string;
  readonly size?: number;
}

const GLYPHS: Readonly<Record<TvIconName, (color: string) => ReactNode>> = {
  play: (color) => <Path d="M7.5 4.8L19.5 12L7.5 19.2V4.8Z" fill={color} />,
  pause: (color) => (
    <>
      <Rect x={6} y={4.5} width={4.2} height={15} rx={1.6} fill={color} />
      <Rect x={13.8} y={4.5} width={4.2} height={15} rx={1.6} fill={color} />
    </>
  ),
  "skip-back": (color) => (
    <>
      <Rect x={5} y={5} width={2.6} height={14} rx={1.3} fill={color} />
      <Path d="M18.5 5.4L9.2 12L18.5 18.6V5.4Z" fill={color} />
    </>
  ),
  "skip-forward": (color) => (
    <>
      <Path d="M5.5 5.4L14.8 12L5.5 18.6V5.4Z" fill={color} />
      <Rect x={16.4} y={5} width={2.6} height={14} rx={1.3} fill={color} />
    </>
  ),
  shuffle: (color) => (
    <Path
      d="M16 4H20V8M4 18L19.5 4.5M20 16V20H16M14.5 14.5L19.5 19.5M4 6L9.5 10.8"
      stroke={color}
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  ),
  repeat: (color) => (
    <Path
      d="M17 3L20.5 6.5L17 10M3.5 11.5V10.5C3.5 8.29 5.29 6.5 7.5 6.5H20.5M7 21L3.5 17.5L7 14M20.5 12.5V13.5C20.5 15.71 18.71 17.5 16.5 17.5H3.5"
      stroke={color}
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  ),
  "repeat-1": (color) => (
    <>
      <Path
        d="M17 3L20.5 6.5L17 10M3.5 11.5V10.5C3.5 8.29 5.29 6.5 7.5 6.5H20.5M7 21L3.5 17.5L7 14M20.5 12.5V13.5C20.5 15.71 18.71 17.5 16.5 17.5H3.5"
        stroke={color}
        strokeWidth={2.2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <Path
        d="M11.2 10.6L12.5 9.6V14.6"
        stroke={color}
        strokeWidth={2.1}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </>
  ),
  plus: (color) => (
    <Path
      d="M12 5V19M5 12H19"
      stroke={color}
      strokeWidth={2.5}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  ),
  check: (color) => (
    <Path
      d="M4.8 12.6L9.6 17.4L19.4 7.2"
      stroke={color}
      strokeWidth={2.6}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  ),
  info: (color) => (
    <>
      <Circle cx={12} cy={12} r={9.2} stroke={color} strokeWidth={2.1} />
      <Path d="M12 11V16.2" stroke={color} strokeWidth={2.3} strokeLinecap="round" />
      <Circle cx={12} cy={7.8} r={1.3} fill={color} />
    </>
  ),
  restart: (color) => (
    <Path
      d="M4 5V10H9M4.6 10A8 8 0 1 1 4.5 14.8"
      stroke={color}
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  ),
  search: (color) => (
    <>
      <Circle cx={10.8} cy={10.8} r={6.8} stroke={color} strokeWidth={2.3} />
      <Path d="M16 16L20.5 20.5" stroke={color} strokeWidth={2.4} strokeLinecap="round" />
    </>
  ),
  lock: (color) => (
    <>
      <Rect x={5.2} y={10.5} width={13.6} height={9.5} rx={2.5} stroke={color} strokeWidth={2.2} />
      <Path
        d="M8.5 10.5V7.8C8.5 5.87 10.07 4.3 12 4.3C13.93 4.3 15.5 5.87 15.5 7.8V10.5"
        stroke={color}
        strokeWidth={2.2}
        strokeLinecap="round"
      />
    </>
  ),
  lyrics: (color) => (
    <>
      <Rect x={9} y={3} width={6} height={11} rx={3} stroke={color} strokeWidth={2.1} />
      <Path
        d="M5.5 11.5C5.5 15.09 8.41 18 12 18C15.59 18 18.5 15.09 18.5 11.5M12 18V21.2"
        stroke={color}
        strokeWidth={2.1}
        strokeLinecap="round"
      />
    </>
  ),
  queue: (color) => (
    <>
      <Path
        d="M11 6H20.5M11 12H20.5M4 18H20.5"
        stroke={color}
        strokeWidth={2.2}
        strokeLinecap="round"
      />
      <Path d="M3.5 5.2V12.8L8.6 9L3.5 5.2Z" fill={color} />
    </>
  ),
  music: (color) => (
    <>
      <Path
        d="M9.5 17.5V6.5L19 4.8V15.5"
        stroke={color}
        strokeWidth={2.2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <Circle cx={7} cy={17.5} r={2.5} fill={color} />
      <Circle cx={16.5} cy={15.5} r={2.5} fill={color} />
    </>
  ),
  "log-out": (color) => (
    <Path
      d="M10 4.5H6C5.17 4.5 4.5 5.17 4.5 6V18C4.5 18.83 5.17 19.5 6 19.5H10M15 8L19.5 12L15 16M9.5 12H19.5"
      stroke={color}
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  ),
  server: (color) => (
    <>
      <Rect x={4} y={4.5} width={16} height={6} rx={2} stroke={color} strokeWidth={2.1} />
      <Rect x={4} y={13.5} width={16} height={6} rx={2} stroke={color} strokeWidth={2.1} />
      <Circle cx={8} cy={7.5} r={1.1} fill={color} />
      <Circle cx={8} cy={16.5} r={1.1} fill={color} />
    </>
  ),
  sliders: (color) => (
    <Path
      d="M4.5 7H20M4.5 17H20M9 4.5V9.5M15 14.5V19.5"
      stroke={color}
      strokeWidth={2.2}
      strokeLinecap="round"
    />
  ),
  phone: (color) => (
    <>
      <Rect x={6.5} y={2.8} width={11} height={18.4} rx={2.6} stroke={color} strokeWidth={2.1} />
      <Path d="M10.8 18H13.2" stroke={color} strokeWidth={2.1} strokeLinecap="round" />
    </>
  ),
  key: (color) => (
    <>
      <Circle cx={8} cy={15.5} r={4.2} stroke={color} strokeWidth={2.1} />
      <Path
        d="M11.2 12.4L19.5 4.2M16 7.7L19 10.6"
        stroke={color}
        strokeWidth={2.1}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </>
  ),
  backspace: (color) => (
    <Path
      d="M8.6 5.5H20.5V18.5H8.6L3 12L8.6 5.5ZM11.4 9.4L16.6 14.6M16.6 9.4L11.4 14.6"
      stroke={color}
      strokeWidth={2.1}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  ),
};

/** Renders a crisp SF-style vector icon scaled cleanly for 10-foot television viewing. */
export function TvIcon({ name, color, size = 24 }: TvIconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      {GLYPHS[name](color)}
    </Svg>
  );
}
