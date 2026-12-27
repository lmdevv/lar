/**
 * The pictures, videos, and originals of photos (ADR 0032), at the address `photoImagePath` writes.
 * Each request is checked anew, one for bytes the browser holds already and each range of a video
 * included: the pass and its session, the seal, then the core on whether the person may see the
 * photo now.
 */
import { join } from "node:path";

import { DERIVED_FILES } from "@lar-media/contracts/photos";
import {
  PHOTO_ALBUM_PARAM,
  PHOTO_IMAGE_PATH,
  photoRenditions,
} from "@lar-media/contracts/photo-seal";
import type { PhotoFile } from "@lar-media/contracts/photo-seal";
import type { VisiblePhoto } from "@lar-media/contracts/models/photos";
import { TICKET_PARAM } from "@lar-media/contracts/ticket";
import { Effect, FileSystem, Layer, Redacted, Result } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { doorOf } from "../http/doors.ts";
import * as MediaConfig from "../media-config.ts";
import { openFileResponse } from "../music/music-responses.ts";
import { isNotFound } from "../platform/file-info.ts";
import * as PhotoGate from "./photo-gate.ts";
import * as PhotoStore from "./photo-store.ts";
import { originalTypeOf, savedAs } from "./photo-types.ts";
import * as PhotoVisibility from "./photo-visibility.ts";
import { NoOriginal, openOriginal } from "./photo-work.ts";

/** The browser keeps the bytes, and asks before it loads them again, so each load is checked. */
const CACHE_CONTROL = "private, no-cache";

/** The most one answer to a player's range holds, so a video is checked again as it plays. */
const PLAY_RANGE_MAX = 8 * 1024 * 1024;

/** Whatever a file holds, a browser that opens it as a page runs nothing in it and loads nothing. */
const FILE_POLICY = "sandbox; default-src 'none'";

/** An id or a version as the core makes them. */
const PART = /^[0-9a-z][0-9a-z-]{0,63}$/u;

const refuse = (status: number, message: string, headers: Readonly<Record<string, string>> = {}) =>
  HttpServerResponse.text(message, {
    status,
    headers: { "cache-control": "no-store", ...headers },
  });

/**
 * The one answer about a photo that is gone, someone else's, or of another version, a file that is
 * not there, and a seal that opens nothing, so none can be told from another.
 */
const notFound = refuse(404, "No such photo");

const unavailable = refuse(503, "The server cannot check this now; try again");

/** The file an address names, or null when no address of the core's would. */
const fileOf = (
  params: Readonly<Record<string, string | undefined>>,
  albumId: string | null,
): PhotoVisibility.AskedFile | null => {
  const { photoId = "", version = "", rendition: named } = params;
  const rendition = photoRenditions.find((known) => known === named);

  return rendition !== undefined &&
    PART.test(photoId) &&
    PART.test(version) &&
    (albumId === null || PART.test(albumId))
    ? { photoId, version, rendition, albumId }
    : null;
};

/** Adds the photo route. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const router = yield* HttpRouter.HttpRouter;
    const config = yield* MediaConfig.Service;
    const gate = yield* PhotoGate.Service;
    const visibility = yield* PhotoVisibility.Service;
    const store = yield* PhotoStore.Service;
    const fs = yield* FileSystem.FileSystem;

    /** Opens a file the person may load until its answer is sent, and describes it. */
    const opened = Effect.fnUntraced(function* (
      { photoId, version, rendition }: PhotoFile,
      visible: VisiblePhoto,
    ) {
      if (visible.kind === "original") {
        const { name } = visible.photo;
        const { path } = yield* openOriginal(visible.photo, store, config);

        return {
          file: yield* fs.open(path),
          contentType: originalTypeOf(name),
          headers: [["content-disposition", savedAs(name)]] as const,
        };
      }

      // The core names where an original is, so one it names no place for is nowhere.
      if (rendition === "original") return yield* new NoOriginal({ reason: "moved" });

      const file = yield* fs.open(join(store.folderOf(photoId, version), DERIVED_FILES[rendition]));

      return rendition === "play"
        ? { file, contentType: "video/mp4", rangeMax: PLAY_RANGE_MAX, headers: [] }
        : { file, contentType: "image/jpeg", headers: [] };
    });

    const image = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;

      if (doorOf(request.headers["host"], config).kind === "guest") return notFound;

      if (request.method !== "GET" && request.method !== "HEAD") {
        return refuse(405, "Use GET or HEAD", { allow: "GET, HEAD" });
      }

      const query = new URLSearchParams(request.url.split("?")[1]);
      const pass = query.get(TICKET_PARAM);
      const admitted = yield* Effect.result(gate.admit(Redacted.make(pass ?? "")));

      // A bad pass is refused before the photo is looked at, so it says nothing of the photo.
      if (Result.isFailure(admitted)) {
        return admitted.failure === "session_unavailable"
          ? unavailable
          : refuse(401, "This pass does not open photos; get another");
      }

      const { principal, sessionEnded } = admitted.success;
      const params = yield* HttpRouter.params;
      const file = fileOf(params, query.get(PHOTO_ALBUM_PARAM));

      if (file === null || !(yield* gate.opens(params["seal"] ?? "", principal, file))) {
        return notFound;
      }

      const visible = yield* visibility.find(principal, file);

      if (visible === null) return notFound;

      const { file: found, ...described } = yield* opened(file, visible);

      return yield* openFileResponse(request, found, {
        ...described,
        cacheControl: CACHE_CONTROL,
        headers: [...described.headers, ["content-security-policy", FILE_POLICY]],
        sessionEnded,
      });
    }).pipe(
      Effect.catchTags({
        NoOriginal: ({ reason }) =>
          Effect.logWarning("PhotoImages.no_original").pipe(
            Effect.annotateLogs({ reason }),
            Effect.as(notFound),
          ),
        // The error's text holds the file's path, which names a person's photo, so it stays out.
        PlatformError: (error) =>
          Effect.logWarning("PhotoImages.unreadable").pipe(
            Effect.annotateLogs({ missing: isNotFound(error) }),
            Effect.as(notFound),
          ),
      }),
      // An answer the server could not read is quoted in the error, with the names in it.
      Effect.catch((error) =>
        Effect.logWarning("PhotoImages.core_unavailable").pipe(
          Effect.annotateLogs({ error: error.name }),
          Effect.as(unavailable),
        ),
      ),
      Effect.withSpan("PhotoImages.image"),
    );

    yield* router.add("*", `${PHOTO_IMAGE_PATH}/:photoId/:version/:rendition/:seal`, image);
  }),
);
