import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SYSTEM_GLASS } from "@/lib/header";

/** The header's height without its large title: iOS 26 made it taller. */
const HEADER = SYSTEM_GLASS ? 54 : 44;

/** How much of a tab's screen is under its header and its tab bar. */
interface Bars {
  readonly bar: number;
  readonly foot: number;
}

/** The bars over a tab's screen. */
export const useBars = (): Bars => {
  const { top, bottom } = useSafeAreaInsets();

  return { bar: top + HEADER, foot: bottom };
};
