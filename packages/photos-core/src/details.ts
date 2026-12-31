import type { PlatformSdk } from "@lar-media/sdk/promise";

import type { Album, AlbumId } from "./album";
import { PhotoId } from "./photo-id";

/** What the server tells of one photo: less of one that the person sees only in an album. */
export type PhotoDetail = Awaited<ReturnType<PlatformSdk["photos"]["assets"]["get"]>>;

/** Everything there is to tell of a photo of the person's vault, or of a library they see. */
export type OwnDetail = Extract<PhotoDetail, { readonly seenIn: "place" }>;

type Camera = NonNullable<OwnDetail["camera"]>;

interface PhotoQuery {
  readonly photoId: PhotoId;
  readonly albumId?: AlbumId;
}

/** What a photo is asked for with: the album it is opened from may be all that shows it. */
export const photoIn = (photo: string, album: Pick<Album, "id"> | null): PhotoQuery => {
  const photoId = PhotoId.make(photo);

  return album === null ? { photoId } : { photoId, albumId: album.id };
};

const HOUR = 60;

/** An offset from UTC, such as `UTC+05:30`. */
export const offsetText = (minutes: number): string => {
  const ahead = Math.abs(minutes);
  const hours = String(Math.floor(ahead / HOUR)).padStart(2, "0");

  return `UTC${minutes < 0 ? "-" : "+"}${hours}:${String(ahead % HOUR).padStart(2, "0")}`;
};

/** How long the shutter was open, such as `1/250 s`. */
const shutterText = (seconds: number): string =>
  seconds > 0 && seconds < 0.4 ? `1/${Math.round(1 / seconds)} s` : `${seconds} s`;

/** A number a file wrote down, without the noise of how it did. */
const plain = (value: number): string =>
  new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value);

/** The camera's name. Many models name their maker already. */
export const cameraName = ({ make, model }: Pick<Camera, "make" | "model">): string | null => {
  if (make === null || model === null) return model ?? make;

  return model.toLowerCase().startsWith(make.toLowerCase()) ? model : `${make} ${model}`;
};

/** How the camera was set, such as `f/1.8 · 1/250 s · ISO 100 · 5.7 mm`, as far as the file says. */
export const settingsOf = ({
  aperture,
  exposureSeconds,
  iso,
  focalLengthMm,
}: Omit<Camera, "make" | "model" | "lens">): string =>
  [
    aperture === null ? null : `f/${plain(aperture)}`,
    exposureSeconds === null ? null : shutterText(exposureSeconds),
    iso === null ? null : `ISO ${iso}`,
    focalLengthMm === null ? null : `${plain(focalLengthMm)} mm`,
  ]
    .filter((part) => part !== null)
    .join(" · ");
