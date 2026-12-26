import { thumbHashToDataURL } from "thumbhash";

/** The fewest bytes a ThumbHash has: its header and first colours. */
const SHORTEST = 5;

/** A tile's blur as an image address; null for one that is not a ThumbHash. */
export const blurImage = (blur: string): string | null => {
  try {
    const bytes = Uint8Array.from(atob(blur), (character) => character.charCodeAt(0));

    return bytes.length < SHORTEST ? null : thumbHashToDataURL(bytes);
  } catch {
    return null;
  }
};
