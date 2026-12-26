/**
 * Lar's typefaces for the TV apps, registered at launch under the names `TYPE` uses.
 */
import { useFonts } from "expo-font";

import geistMonoMedium from "../assets/fonts/GeistMono-Medium.ttf";
import geistMonoRegular from "../assets/fonts/GeistMono-Regular.ttf";
import interTightBold from "../assets/fonts/InterTight-Bold.ttf";
import interTightExtraBold from "../assets/fonts/InterTight-ExtraBold.ttf";
import interTightMedium from "../assets/fonts/InterTight-Medium.ttf";
import interTightRegular from "../assets/fonts/InterTight-Regular.ttf";
import interTightSemiBold from "../assets/fonts/InterTight-SemiBold.ttf";

const FACES = {
  "InterTight-Regular": interTightRegular,
  "InterTight-Medium": interTightMedium,
  "InterTight-SemiBold": interTightSemiBold,
  "InterTight-Bold": interTightBold,
  "InterTight-ExtraBold": interTightExtraBold,
  "GeistMono-Regular": geistMonoRegular,
  "GeistMono-Medium": geistMonoMedium,
};

/** Whether text may render: true once the fonts load, or when loading fails and the system font stands in. */
export const useTvFonts = (): boolean => {
  const [loaded, error] = useFonts(FACES);

  return loaded || error !== null;
};
