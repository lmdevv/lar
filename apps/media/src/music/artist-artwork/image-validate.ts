/**
 * Pure binary header parser and dimensional validator for artist artwork (JPEG, PNG, and WebP).
 * Parses image headers directly from bytes without external native dependencies or ffmpeg.
 */
import { Buffer } from "node:buffer";

import { ARTIST_ARTWORK_MAX_BYTES } from "@lar-media/contracts/artist-artwork";
import type { ArtistArtworkSlot } from "@lar-media/contracts/artist-artwork";
import { Option, Result } from "effect";

/** Supported raster image formats for artist artwork. */
type ImageFormat = "jpeg" | "png" | "webp";

/** Format and pixel dimensions read from an image header. */
export interface ImageDimensions {
  readonly format: ImageFormat;
  readonly width: number;
  readonly height: number;
}

/** A small file can hold a huge image, which a resize or a browser would decode in full. */
const MAX_PIXELS = 100_000_000;

const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");

const sized = (
  format: ImageFormat,
  width: number,
  height: number,
): Option.Option<ImageDimensions> =>
  width > 0 && height > 0 ? Option.some({ format, width, height }) : Option.none();

const inspectPng = (bytes: Buffer): Option.Option<ImageDimensions> =>
  bytes.length >= 24 &&
  bytes.subarray(0, 8).equals(PNG_SIGNATURE) &&
  bytes.readUInt32BE(8) >= 13 &&
  bytes.toString("latin1", 12, 16) === "IHDR"
    ? sized("png", bytes.readUInt32BE(16), bytes.readUInt32BE(20))
    : Option.none();

const isSofMarker = (marker: number): boolean =>
  (marker >= 0xc0 && marker <= 0xc3) ||
  (marker >= 0xc5 && marker <= 0xc7) ||
  (marker >= 0xc9 && marker <= 0xcb) ||
  (marker >= 0xcd && marker <= 0xcf);

const isStandaloneMarker = (marker: number): boolean =>
  marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8);

const inspectJpeg = (bytes: Buffer): Option.Option<ImageDimensions> => {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return Option.none();

  let offset = 2;

  while (offset < bytes.byteLength) {
    if (bytes[offset] !== 0xff) return Option.none();

    while (offset < bytes.byteLength && bytes[offset] === 0xff) offset += 1;

    if (offset >= bytes.byteLength) return Option.none();

    const marker = bytes[offset] ?? 0;

    offset += 1;

    // End of image or start of entropy-coded scan before any SOF frame header.
    if (marker === 0xd9 || marker === 0xda) return Option.none();

    if (isStandaloneMarker(marker)) continue;

    if (offset + 2 > bytes.byteLength) return Option.none();

    const segmentLength = bytes.readUInt16BE(offset);

    if (segmentLength < 2 || offset + segmentLength > bytes.byteLength) return Option.none();

    if (isSofMarker(marker)) {
      if (segmentLength < 7 || offset + 7 > bytes.byteLength) return Option.none();

      return sized("jpeg", bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3));
    }

    offset += segmentLength;
  }

  return Option.none();
};

const inspectWebp = (bytes: Buffer): Option.Option<ImageDimensions> => {
  if (bytes.toString("latin1", 0, 4) !== "RIFF" || bytes.toString("latin1", 8, 12) !== "WEBP") {
    return Option.none();
  }

  const chunk = bytes.toString("latin1", 12, 16);

  if (chunk === "VP8 " && bytes.length >= 30) {
    const isKeyFrame = (bytes.readUInt8(20) & 0x01) === 0 && bytes.readUIntBE(23, 3) === 0x9d012a;

    return isKeyFrame
      ? sized("webp", bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff)
      : Option.none();
  }

  if (chunk === "VP8L" && bytes.length >= 25 && bytes[20] === 0x2f) {
    const bits = bytes.readUInt32LE(21);

    return sized("webp", (bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  }

  return chunk === "VP8X" && bytes.length >= 30 && bytes.readUInt32LE(16) >= 10
    ? sized("webp", bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1)
    : Option.none();
};

/**
 * Inspects the binary header of `bytes` and returns its format (`jpeg`, `png`, or `webp`) and
 * pixel dimensions, or `None` when the header is missing, corrupt, or another format.
 */
export const inspectImage = (image: Uint8Array): Option.Option<ImageDimensions> => {
  const bytes = Buffer.from(image.buffer, image.byteOffset, image.byteLength);

  return inspectPng(bytes).pipe(
    Option.orElse(() => inspectJpeg(bytes)),
    Option.orElse(() => inspectWebp(bytes)),
  );
};

/** Validates an image of any shape: JPEG/PNG/WebP, <= 12 MiB, <= 100 megapixels. */
export const validateImage = (bytes: Uint8Array): Result.Result<ImageDimensions, string> => {
  if (bytes.byteLength === 0) return Result.fail("Image is empty");

  if (bytes.byteLength > ARTIST_ARTWORK_MAX_BYTES)
    return Result.fail("Image exceeds the 12 MiB limit");

  const dimensions = Option.getOrNull(inspectImage(bytes));

  if (dimensions === null) {
    return Result.fail("Unsupported or unreadable image format (expected JPEG, PNG, or WebP)");
  }

  return dimensions.width * dimensions.height > MAX_PIXELS
    ? Result.fail("Image exceeds the 100 megapixel limit")
    : Result.succeed(dimensions);
};

/** Validates a remotely fetched artist portrait: JPEG/PNG/WebP, <= 12 MiB, >= 400x400, 0.5..2.0 aspect. */
export const validateRemotePortrait = (bytes: Uint8Array): Result.Result<ImageDimensions, string> =>
  Result.flatMap(validateImage(bytes), (dimensions) => {
    if (dimensions.width < 400 || dimensions.height < 400) {
      return Result.fail("Portrait image must be at least 400x400 pixels");
    }

    const aspect = dimensions.width / dimensions.height;

    if (aspect < 0.5 || aspect > 2.0) {
      return Result.fail("Portrait image aspect ratio must be between 0.5 and 2.0");
    }

    return Result.succeed(dimensions);
  });

/** Validates a remotely fetched widescreen artist banner: JPEG/PNG/WebP, <= 12 MiB, >= 1000x350, 1.35..5.0 aspect. */
export const validateRemoteBanner = (bytes: Uint8Array): Result.Result<ImageDimensions, string> =>
  Result.flatMap(validateImage(bytes), (dimensions) => {
    if (dimensions.width < 1000 || dimensions.height < 350) {
      return Result.fail("Banner image must be at least 1000x350 pixels");
    }

    const aspect = dimensions.width / dimensions.height;

    if (aspect < 1.35 || aspect > 5.0) {
      return Result.fail("Banner image aspect ratio must be between 1.35 and 5.0");
    }

    return Result.succeed(dimensions);
  });

/** Validates a manually uploaded artist artwork override: JPEG/PNG/WebP, <= 12 MiB, >= 100x100. */
export const validateManualUpload = (
  bytes: Uint8Array,
  slot: ArtistArtworkSlot,
): Result.Result<ImageDimensions, string> =>
  Result.flatMap(validateImage(bytes), (dimensions) => {
    if (dimensions.width < 100 || dimensions.height < 100) {
      const label = slot === "portrait" ? "Portrait" : "Cover";

      return Result.fail(`${label} image must be at least 100x100 pixels`);
    }

    return Result.succeed(dimensions);
  });
