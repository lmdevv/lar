import { extname } from "node:path";

/**
 * The content types of photo files a browser may be able to show, by extension. It is told what a
 * file's name says and never what its bytes look like, so a page renamed to `.jpg` is a broken
 * picture.
 */
const TYPES: ReadonlyMap<string, string> = new Map([
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".jpe", "image/jpeg"],
  [".png", "image/png"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
  [".avif", "image/avif"],
  [".tif", "image/tiff"],
  [".tiff", "image/tiff"],
  [".heic", "image/heic"],
  [".heif", "image/heif"],
  [".hif", "image/heif"],
  [".mp4", "video/mp4"],
  [".m4v", "video/mp4"],
  [".mov", "video/quicktime"],
  [".3gp", "video/3gpp"],
  [".3g2", "video/3gpp2"],
  [".webm", "video/webm"],
  [".mkv", "video/x-matroska"],
]);

/** The content type an original is served as; a raw photo, or any other file, is only bytes. */
export const originalTypeOf = (name: string): string =>
  TYPES.get(extname(name).toLowerCase()) ?? "application/octet-stream";

/** The characters RFC 8187 has escaped and `encodeURIComponent` leaves. */
const UNESCAPED = /['()*]/gu;

const escaped = (character: string): string =>
  `%${character.charCodeAt(0).toString(16).toUpperCase()}`;

/** The `Content-Disposition` that has a browser save a file under `name` rather than open it. */
export const savedAs = (name: string): string =>
  `attachment; filename*=UTF-8''${encodeURIComponent(name.toWellFormed()).replaceAll(UNESCAPED, escaped)}`;
