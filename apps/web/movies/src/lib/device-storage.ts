import { readStorage, writeStorage } from "@lar-media/ui/lib/browser-storage";
import { Option, Schema } from "effect";

import { QualityChoice } from "@/playback/quality";

const QUALITY_KEY = "movies.quality.v1";

const decodeQuality = Schema.decodeUnknownOption(QualityChoice);

/** The stream quality last chosen in the player on this browser; `auto` when none. */
export const loadQualityChoice = (): QualityChoice =>
  Option.getOrElse(decodeQuality(readStorage(QUALITY_KEY)), () => "auto" as const);

/** Remembers the stream quality chosen on this browser. */
export const saveQualityChoice = (choice: QualityChoice): void => {
  writeStorage(QUALITY_KEY, choice);
};
