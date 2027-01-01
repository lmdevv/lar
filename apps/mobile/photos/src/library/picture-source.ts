import type { PictureFile } from "@lar-media/photos-core/tile";
import type { ImageSource } from "expo-image";

/** What decides where a picture loads from. */
export interface SourceOf {
  /** A file's address now; null while there is no pass for it yet. */
  readonly addressOf: (file: PictureFile) => string | null;
  /** Whether the pictures the phone keeps are this session's, so they may be shown. */
  readonly isOpen: boolean;
}

/** What names a file whatever its address is, which changes with the pass every few hours. */
export const keyOf = ({ photoId, version, rendition }: PictureFile): string =>
  `${photoId}/${version}/${rendition}`;

/** What a picture loads from while there is no pass: only what the phone keeps answers it. */
const KEPT = "photo:/";

/**
 * What the image view loads for a file, which the phone then keeps by {@link keyOf}. Null while the
 * pictures on the phone may be another one's, since those would answer for it.
 */
export const pictureSource = (
  { addressOf, isOpen }: SourceOf,
  file: PictureFile,
): ImageSource | null => {
  if (!isOpen) return null;

  const cacheKey = keyOf(file);

  return { uri: addressOf(file) ?? `${KEPT}${cacheKey}`, cacheKey };
};
