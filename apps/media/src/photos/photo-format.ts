/**
 * What a photo file is, as far as reading it goes. exiftool names a file's type from its content,
 * and by its extension only where the content is shared (most RAW files are TIFFs), so an iPhone
 * HEIC saved as `.jpg` is still a HEIC here. This table is the one place that says how each type
 * is read.
 */

/** How a file's picture is read. */
export type PhotoFormat =
  | {
      readonly type: "image";
      /** The ffmpeg demuxer that reads it, named so ffmpeg never guesses from a crafted file. */
      readonly demuxer: string;
      /** Whether it can have transparent pixels, which a JPEG cannot keep. */
      readonly transparency: boolean;
      /**
       * Whether its decoder, told to stop at any fault, stops at a tag it does not know too, as
       * TIFF's does. It says of the faults in a picture either way.
       */
      readonly stopsAtTags: boolean;
    }
  /**
   * HEIC and AVIF, which only heif-dec may decode: a phone stores the picture as a grid of tiles,
   * and ffmpeg 7.1 exits 0 having decoded the first tile alone.
   */
  | { readonly type: "heif" }
  /** A camera's sensor data, shown by the largest JPEG the camera embedded in it. */
  | { readonly type: "raw" }
  | { readonly type: "video"; readonly demuxer: string };

/** An embedded or decoded picture the tools wrote as a plain JPEG. */
export const PLAIN_JPEG = { demuxer: "jpeg_pipe", transparency: false, stopsAtTags: false };

const JPEG: PhotoFormat = { type: "image", ...PLAIN_JPEG };

const PNG: PhotoFormat = { ...JPEG, demuxer: "png_pipe", transparency: true };

const WEBP: PhotoFormat = { ...PNG, demuxer: "webp_pipe" };

const GIF: PhotoFormat = { ...PNG, demuxer: "gif" };

const TIFF: PhotoFormat = { ...PNG, demuxer: "tiff_pipe", stopsAtTags: true };

const HEIF: PhotoFormat = { type: "heif" };

const RAW: PhotoFormat = { type: "raw" };

const MP4: PhotoFormat = { type: "video", demuxer: "mov" };

const MATROSKA: PhotoFormat = { type: "video", demuxer: "matroska" };

/** By exiftool's `FileType`, of which some formats have several. */
const FORMATS: ReadonlyMap<string, PhotoFormat> = new Map<string, PhotoFormat>([
  ["JPEG", JPEG],
  // A JPEG followed by more pictures, such as a gain map.
  ["MPO", JPEG],
  // One that says it shows a scene from two sides, for each eye.
  ["JPS", JPEG],
  ["PNG", PNG],
  ["APNG", PNG],
  ["WEBP", WEBP],
  ["WEBP (lossless)", WEBP],
  ["Extended WEBP", WEBP],
  ["Extended WEBP (lossless)", WEBP],
  ["GIF", GIF],
  ["TIFF", TIFF],
  ["HEIC", HEIF],
  ["HEICS", HEIF],
  ["HEIF", HEIF],
  ["HEIFS", HEIF],
  ["AVIF", HEIF],
  ["DNG", RAW],
  ["CR2", RAW],
  ["CR3", RAW],
  ["NEF", RAW],
  // Also the NEF of Nikon's Z cameras since the Z8.
  ["NRW", RAW],
  ["ARW", RAW],
  ["RAF", RAW],
  ["ORF", RAW],
  ["RW2", RAW],
  ["MP4", MP4],
  ["MOV", MP4],
  ["M4V", MP4],
  ["3GP", MP4],
  ["3G2", MP4],
  ["MKV", MATROSKA],
  ["WEBM", MATROSKA],
]);

/** The brands of which every HEIC or AVIF lists one. A video with a picture beside it may too. */
const HEIF_BRANDS = ["mif1", "msf1", "miaf"];

/** The main brands of ordinary videos, of those exiftool calls an `MP4`. */
const VIDEO_BRAND = /^(?:iso.|mp4.|mp71|avc1|dash|cmf.|MSNV|XAVC)$/u;

/**
 * How to read a file of exiftool's `FileType`, or undefined when Lar shows no such file. exiftool
 * also calls a HEIC or AVIF an MP4 when it does not know its main brand, so `mainBrand` and
 * `brands`, the `MajorBrand` and `CompatibleBrands` of an MP4, tell it from a video.
 */
export const photoFormatOf = (
  fileType: string,
  mainBrand: string,
  brands: ReadonlyArray<unknown>,
): PhotoFormat | undefined =>
  fileType === "MP4" &&
  !VIDEO_BRAND.test(mainBrand) &&
  HEIF_BRANDS.some((brand) => brands.includes(brand))
    ? HEIF
    : FORMATS.get(fileType);
