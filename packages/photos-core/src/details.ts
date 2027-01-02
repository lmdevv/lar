import type { PlatformSdk } from "@lar-media/sdk/promise";

import type { Album, AlbumId } from "./album";
import { momentTitle } from "./dates";
import { PhotoId } from "./photo-id";
import { fileOf } from "./row";
import { lengthOf } from "./tile-words";
import type { PictureFile } from "./tile";

/** What the server tells of one photo: less of one that the person sees only in an album. */
export type PhotoDetail = Awaited<ReturnType<PlatformSdk["photos"]["assets"]["get"]>>;

/** Everything there is to tell of a photo of the person's vault, or of a library they see. */
export type OwnDetail = Extract<PhotoDetail, { readonly seenIn: "place" }>;

/** What an album tells of a photo it lends. The rest stays with whose photo it is. */
type LentDetail = Extract<PhotoDetail, { readonly seenIn: "album" }>;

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

const UNITS = ["byte", "kilobyte", "megabyte", "gigabyte"] as const;

const STEP = 1000;

/** A file's size, such as `4.2 MB`. */
export const sizeText = (bytes: number): string => {
  const step = Math.min(
    UNITS.length - 1,
    Math.floor(Math.log(Math.max(1, bytes)) / Math.log(STEP)),
  );

  // Rounded here too, since Hermes writes every digit of a number that has a unit.
  const shown = Math.round((bytes / STEP ** step) * 10) / 10;

  return new Intl.NumberFormat(undefined, {
    style: "unit",
    unit: UNITS[step] ?? "byte",
    unitDisplay: "short",
    maximumFractionDigits: 1,
  }).format(shown);
};

/** One thing to tell of a photo: its name, and its lines, the first of which says the most. */
export interface Fact {
  readonly name: "Taken" | "File" | "Clip" | "Size" | "Camera" | "Place" | "Kept in" | "Added by";
  readonly lines: ReadonlyArray<string>;
}

const DEGREES = 5;

const joined = (...parts: ReadonlyArray<string | null>): string =>
  parts.filter((part) => part !== null).join(" · ");

const pixelsOf = ({ width, height }: Pick<PhotoDetail, "width" | "height">): string | null =>
  width === null || height === null ? null : `${width} × ${height}`;

type Told = readonly [Fact["name"], ReadonlyArray<string | null>];

const lentFacts = (detail: LentDetail): ReadonlyArray<Told> => [
  ["Taken", [momentTitle(detail.takenAt)]],
  ["Size", [pixelsOf(detail)]],
  ["Added by", [detail.addedBy?.name ?? null]],
];

const ownFacts = (detail: OwnDetail): ReadonlyArray<Told> => {
  const { camera, clip, position, place, takenOffset, takenFrom } = detail;

  return [
    [
      "Taken",
      [
        momentTitle(detail.takenAt),
        takenOffset === null ? null : offsetText(takenOffset),
        takenFrom === "exif" ? null : "Guessed from the file",
      ],
    ],
    ["File", [detail.name, joined(pixelsOf(detail), sizeText(detail.bytes))]],
    [
      "Clip",
      clip === null
        ? []
        : [
            clip.name,
            joined(
              clip.durationMs === null ? null : lengthOf(clip.durationMs),
              sizeText(clip.bytes),
            ),
          ],
    ],
    ["Camera", camera === null ? [] : [cameraName(camera), camera.lens, settingsOf(camera)]],
    [
      "Place",
      position === null
        ? []
        : [`${position.lat.toFixed(DEGREES)}, ${position.lng.toFixed(DEGREES)}`],
    ],
    ["Kept in", [place.kind === "vault" ? "Your vault" : place.name]],
  ];
};

/** What is known of a photo, in words: when, what file, with what camera, where, and whose. */
export const photoFacts = (detail: PhotoDetail): ReadonlyArray<Fact> =>
  (detail.seenIn === "album" ? lentFacts(detail) : ownFacts(detail)).flatMap(([name, all]) => {
    const lines = all.flatMap((line) => (line === null || line === "" ? [] : [line]));

    return lines.length === 0 ? [] : [{ name, lines }];
  });

/** The files of an open photo that the server offers now; null for each it does not. */
export interface OpenFiles {
  /** Its own file, as it was put in. */
  readonly original: PictureFile | null;
  /** What plays a video: the copy made for playing, or the video itself until there is one. */
  readonly film: PictureFile | null;
  /** What plays a Live Photo's clip, in the same way. */
  readonly clip: PictureFile | null;
  /** The clip's own file. */
  readonly clipOriginal: PictureFile | null;
}

/**
 * The files to open a photo with.
 *
 * @param album - The album the photo is open in, which lends the clip of a photo it lends too.
 */
export const openFiles = (detail: PhotoDetail, album: AlbumId | null): OpenFiles => {
  const { clip, inVault, seals } = detail;
  const original = fileOf(detail, "original", seals.original, album);

  const clipFile = (rendition: "play" | "original"): PictureFile | null =>
    clip === null ? null : fileOf({ ...clip, inVault }, rendition, clip.seals[rendition], album);

  const clipOriginal = clipFile("original");

  return {
    original,
    film: fileOf(detail, "play", seals.play, album) ?? original,
    clip: clipFile("play") ?? clipOriginal,
    clipOriginal,
  };
};
