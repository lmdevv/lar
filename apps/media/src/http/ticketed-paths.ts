/** The paths whose URLs carry tickets or OAuth parameters, which logs and traces treat with care. */
import { PHOTO_IMAGE_PATH } from "@lar-media/contracts/photo-seal";
import { PHOTO_UPLOADS_PATH } from "@lar-media/contracts/photo-uploads";
import { FindMyWay } from "effect/http";

/** Photos' files. Their paths name a photo and carry its seal, so no log holds one (ADR 0032). */
export const PHOTO_FILES = `${PHOTO_IMAGE_PATH}/` as const;

/** Uploads into vaults. Their paths name an original's file on the disk (ADR 0032). */
export const PHOTO_UPLOADS = `${PHOTO_UPLOADS_PATH}/` as const;

/** Every such path, as the start of the routes under it. */
export const TICKETED_PATHS = [
  "/media/",
  "/music/",
  "/artwork/",
  PHOTO_FILES,
  PHOTO_UPLOADS,
  "/api/oauth/",
] as const;

const routes = FindMyWay.make<string>();

for (const path of TICKETED_PATHS) routes.on("GET", `${path}*`, path);

/**
 * Which of `TICKETED_PATHS` request URL `url` is under, as the router reads it, so in any case and
 * with characters escaped or slashes doubled.
 */
export const ticketedPathOf = (url: string): string | undefined => routes.find("GET", url)?.handler;
