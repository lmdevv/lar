/**
 * What exiftool's tags say about a photo or video: what it is, when and where it was taken, and by
 * which camera. Pure: exiftool's output comes in as text.
 */
import { basename } from "node:path";

import type { EpochMillis } from "@lar-media/contracts/units";
import { Effect, Predicate, Schema } from "effect";

import {
  MAX_OFFSET_MINUTES,
  parseNameDate,
  parseTagDate,
  type TaggedDate,
  WallClockMillis,
} from "./photo-dates.ts";
import { type PhotoFormat, photoFormatOf } from "./photo-format.ts";

/** A photo or video file to read. */
export interface PhotoFile {
  readonly path: string;
  /**
   * The name the person knows the file by, where a date may be; by default the path's own. An
   * uploaded file is stored under another name.
   */
  readonly name?: string;
  /** When the file was last changed where it came from, the last resort for when it was taken. */
  readonly modifiedAt: EpochMillis;
}

/** The camera a photo was taken with, as far as the file says. */
interface PhotoCamera {
  readonly make: string | null;
  readonly model: string | null;
  readonly lens: string | null;
}

/** Where a photo was taken, in degrees: north and east are positive. */
interface PhotoPosition {
  readonly lat: number;
  readonly lng: number;
}

/** When a photo was taken. */
interface PhotoTaken {
  /** The wall-clock time where it was taken, as if that clock showed UTC. */
  readonly takenAt: WallClockMillis;
  /** Minutes that clock was ahead of UTC; null when nothing says. */
  readonly takenOffset: number | null;
  /** What says so: the file's own metadata, a date in its name, or its modification time. */
  readonly takenFrom: "exif" | "filename" | "modified";
}

/** What a photo's tags say, before its picture is decoded. */
export interface PhotoMetadata extends PhotoTaken {
  /** The file's absolute path. */
  readonly path: string;
  readonly format: PhotoFormat;
  /** How the stored picture is turned to be upright, as EXIF numbers it; 1 is not at all. */
  readonly orientation: number;
  /** How many pixels the file says its picture has; null when it does not say. */
  readonly pixels: number | null;
  readonly camera: PhotoCamera | null;
  readonly position: PhotoPosition | null;
  /** Shared by the picture and the video of one Apple Live Photo; null for any other file. */
  readonly liveId: string | null;
}

/** The longest text a tag may give. Real names are far shorter, and this goes in a database row. */
const LONGEST_TEXT = 200;

/**
 * What has exiftool print the tags `photoMetadata` reads for `parseTags`, each as `group:name`, and
 * those ending in `#` as the file holds them, not in words. Without `JSONQ` it prints a text that
 * looks like a number as one, which changes `1.50`, and `1E999` breaks what it prints of every file.
 * The filter shortens texts far longer than Lar takes, of which a crafted file may hold megabytes. It
 * leaves tags ending in `#` alone.
 */
export const PHOTO_TAGS: ReadonlyArray<string> = [
  "-json",
  "-G0",
  "-api",
  "StructFormat=JSONQ",
  "-api",
  "Filter=$_ = substr($_, 0, 1000) if length > 1000",
  "-FileType",
  "-QuickTime:MajorBrand#",
  "-QuickTime:CompatibleBrands",
  "-ImageWidth#",
  "-ImageHeight#",
  // The first image's own: a thumbnail's says nothing about the photo, and browsers skip XMP's.
  "-IFD0:Orientation#",
  "-SubSecDateTimeOriginal",
  "-DateTimeOriginal",
  "-EXIF:OffsetTimeOriginal",
  "-SubSecCreateDate",
  "-CreateDate",
  "-EXIF:OffsetTimeDigitized",
  "-CreationDate",
  "-SubSecModifyDate",
  "-ModifyDate",
  "-EXIF:OffsetTime",
  "-Make",
  "-Model",
  "-LensModel",
  "-EXIF:GPSLatitude#",
  "-EXIF:GPSLatitudeRef#",
  "-EXIF:GPSLongitude#",
  "-EXIF:GPSLongitudeRef#",
  "-XMP:GPSLatitude#",
  "-XMP:GPSLongitude#",
  "-Composite:GPSLatitude#",
  "-Composite:GPSLongitude#",
  "-ContentIdentifier",
];

const Tags = Schema.Record(Schema.String, Schema.Json);

/** One file's tags by `group:name`, as exiftool prints `PHOTO_TAGS`: a number is a text too. */
type Tags = typeof Tags.Type;

const decodeTags = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Tags)));

/** Reads what exiftool prints for `PHOTO_TAGS` into each file's tags, by the path exiftool was given. */
export const parseTags = (
  output: string,
): Effect.Effect<ReadonlyMap<string, Tags>, Schema.SchemaError> =>
  // exiftool prints nothing at all when it could open none of its files.
  output.trim() === ""
    ? Effect.succeed(new Map())
    : decodeTags(output).pipe(
        Effect.map(
          (files) =>
            new Map(
              files.flatMap((tags) => {
                const path = tags["SourceFile"];

                return Predicate.isString(path) ? [[path, tags] as const] : [];
              }),
            ),
        ),
      );

/** The tags called `name`, those of the groups `first` before any other group's. */
const tagsNamed = (
  tags: Tags,
  name: string,
  first: ReadonlyArray<string> = ["EXIF"],
): ReadonlyArray<readonly [string, Schema.Json]> => {
  const named = Object.entries(tags).filter(([key]) => key.endsWith(`:${name}`));
  const isFirst = ([key]: readonly [string, unknown]) => first.includes(key.split(":")[0] ?? "");

  return [...named.filter(isFirst), ...named.filter((entry) => !isFirst(entry))];
};

/** A tag's text, or null. */
const asText = (value: Schema.Json | undefined): string | null => {
  if (!Predicate.isString(value)) return null;
  const text = value.trim();

  // Sony writes `----` for a lens that does not say what it is.
  return /[\p{L}\p{N}]/u.test(text) && text.length <= LONGEST_TEXT ? text : null;
};

/** A tag's number, or null. */
const asNumber = (value: Schema.Json | undefined): number | null => {
  const number = Number(asText(value) ?? Number.NaN);

  return Number.isFinite(number) ? number : null;
};

const textOf = (tags: Tags, name: string): string | null => asText(tagsNamed(tags, name)[0]?.[1]);

/** Where a file says its own picture's size. XMP may hold that of the uncropped original. */
const SIZE_GROUPS = ["File", "PNG", "GIF", "RIFF", "QuickTime"];

/** How many pixels a file says its picture has; null when it does not say. */
export const pixelsOf = (tags: Tags): number | null => {
  const [width, height] = ["ImageWidth", "ImageHeight"].map((name) =>
    asNumber(tagsNamed(tags, name, SIZE_GROUPS)[0]?.[1]),
  );

  return width == null || height == null ? null : width * height;
};

/** The EXIF tag that holds the offset of each date EXIF may hold. */
const OFFSETS: ReadonlyMap<string, string> = new Map([
  ["SubSecDateTimeOriginal", "EXIF:OffsetTimeOriginal"],
  ["DateTimeOriginal", "EXIF:OffsetTimeOriginal"],
  ["SubSecCreateDate", "EXIF:OffsetTimeDigitized"],
  ["CreateDate", "EXIF:OffsetTimeDigitized"],
  ["SubSecModifyDate", "EXIF:OffsetTime"],
  ["ModifyDate", "EXIF:OffsetTime"],
]);

/**
 * The date in the tag `key` called `name`. exiftool puts an offset such as `+09:00` into the
 * composite date and leaves out one such as `+0900`, which only its own tag has then.
 */
const dateIn = (
  tags: Tags,
  name: string,
  [key, value]: readonly [string, Schema.Json],
  latest: number,
): TaggedDate | undefined => {
  const text = asText(value) ?? "";
  const date = parseTagDate(text, latest);
  const isExif = key.startsWith("EXIF:") || key.startsWith("Composite:");
  const offset = isExif ? asText(tags[OFFSETS.get(name) ?? ""]) : null;

  return date?.offset === null && offset !== null
    ? (parseTagDate(`${text}${offset}`, latest) ?? date)
    : date;
};

/** The real dates no later than `latest` that the tags `names` hold, in their order. */
const datesOf = (
  tags: Tags,
  names: ReadonlyArray<string>,
  latest: number,
): ReadonlyArray<TaggedDate> =>
  names.flatMap((name) =>
    tagsNamed(tags, name).flatMap((tag) => dateIn(tags, name, tag, latest) ?? []),
  );

/** The dates a picture may hold, best first: when it was taken, then when it was digitized. */
const PICTURE_DATES = [
  "SubSecDateTimeOriginal",
  "DateTimeOriginal",
  "SubSecCreateDate",
  "CreateDate",
];

/** When a file says it was last changed: the last its own metadata says of when it was taken. */
const CHANGE_DATES = ["SubSecModifyDate", "ModifyDate"];

const MINUTE = 60_000;

const DAY = 24 * 60 * MINUTE;

const fromTag = (date: TaggedDate): PhotoTaken => ({
  takenAt: date.at,
  takenOffset: date.offset,
  takenFrom: "exif",
});

const takenOf = (format: PhotoFormat, tags: Tags, file: PhotoFile, now: number): PhotoTaken => {
  // A clock east of here may already show tomorrow.
  const latest = now + DAY;
  const named = parseNameDate(file.name ?? basename(file.path), latest);
  const [changed] = datesOf(tags, CHANGE_DATES, latest);

  const fromName =
    named === undefined
      ? undefined
      : ({ takenAt: named.at, takenOffset: null, takenFrom: "filename" } as const);

  if (format.type === "video") {
    // Apple's `CreationDate` and some cameras' `DateTimeOriginal` hold the clock where it was
    // filmed. `CreateDate`, all that Android writes, is UTC, and so is Matroska's date.
    const filmed = datesOf(tags, ["CreationDate", "DateTimeOriginal"], latest);
    const created = datesOf(tags, ["CreateDate"], latest);

    const local =
      filmed.find((date) => !date.utc) ?? created.find((date) => date.offset !== null && !date.utc);

    if (local !== undefined) return fromTag(local);
    const utc = filmed[0] ?? created[0];

    if (utc !== undefined) {
      // Android names a video by the local clock. A name no further from the UTC date than a time
      // zone can be tells the same moment by that clock.
      const agrees =
        named?.timed === true && Math.abs(named.at - utc.at) <= MAX_OFFSET_MINUTES * MINUTE;

      return agrees && fromName !== undefined ? fromName : fromTag({ ...utc, offset: 0 });
    }
  } else {
    const [date] = datesOf(tags, PICTURE_DATES, latest);

    if (date !== undefined) return fromTag(date);
  }

  if (fromName !== undefined) return fromName;

  if (changed !== undefined) {
    return fromTag(format.type === "video" ? { ...changed, offset: changed.offset ?? 0 } : changed);
  }

  return {
    takenAt: WallClockMillis.make(Math.min(file.modifiedAt, latest)),
    takenOffset: null,
    takenFrom: "modified",
  };
};

const cameraOf = (tags: Tags): PhotoCamera | null => {
  const make = textOf(tags, "Make");
  const model = textOf(tags, "Model");
  const lens = textOf(tags, "LensModel");

  return make === null && model === null && lens === null ? null : { make, model, lens };
};

/** A coordinate EXIF holds without a sign, given one by the letter of the hemisphere it names. */
const signedBy = (
  value: number | null,
  hemisphere: string | null,
  [positive, negative]: readonly [string, string],
): number | null => {
  const letter = hemisphere?.charAt(0).toUpperCase();

  if (value === null || (letter !== positive && letter !== negative)) return null;

  return letter === negative ? -value : value;
};

const positionAt = (lat: number | null, lng: number | null): PhotoPosition | null => {
  if (lat === null || lng === null || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;

  // Cameras write zeros while they have no fix.
  return lat === 0 && lng === 0 ? null : { lat, lng };
};

const positionOf = (tags: Tags): PhotoPosition | null => {
  const [lat, lng] = [asNumber(tags["EXIF:GPSLatitude"]), asNumber(tags["EXIF:GPSLongitude"])];

  const fromExif = positionAt(
    signedBy(lat, asText(tags["EXIF:GPSLatitudeRef"]), ["N", "S"]),
    signedBy(lng, asText(tags["EXIF:GPSLongitudeRef"]), ["E", "W"]),
  );

  const fromXmp = positionAt(asNumber(tags["XMP:GPSLatitude"]), asNumber(tags["XMP:GPSLongitude"]));

  if (fromExif !== null || fromXmp !== null || lat !== null || lng !== null) {
    return fromExif ?? fromXmp;
  }

  // A video's, with its sign. Of EXIF's, this tag is positive where the hemisphere is unknown.
  return positionAt(
    asNumber(tags["Composite:GPSLatitude"]),
    asNumber(tags["Composite:GPSLongitude"]),
  );
};

/**
 * What `tags` say at the time `now` about `file` at `path`, or undefined when it is nothing Lar
 * shows.
 */
export const photoMetadata = (
  tags: Tags,
  file: PhotoFile,
  path: string,
  now: number,
): PhotoMetadata | undefined => {
  const mainBrand = textOf(tags, "MajorBrand") ?? "";
  // A list, or a text when there is one brand.
  const brands = [tags["QuickTime:CompatibleBrands"]].flat();
  const format = photoFormatOf(textOf(tags, "FileType") ?? "", mainBrand, brands);

  if (format === undefined) return undefined;

  return {
    path,
    format,
    orientation: asNumber(tagsNamed(tags, "Orientation")[0]?.[1]) ?? 1,
    pixels: pixelsOf(tags),
    ...takenOf(format, tags, file, now),
    camera: cameraOf(tags),
    position: positionOf(tags),
    liveId: textOf(tags, "ContentIdentifier"),
  };
};
