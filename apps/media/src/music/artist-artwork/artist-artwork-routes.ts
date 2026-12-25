/**
 * Manual artist artwork upload command route (`artistArtwork.upload` -> `POST /api/music/artists/artwork`).
 * Verifies the caller may manage the artist's music library, decodes and validates the uploaded
 * JPEG/PNG/WebP bytes, stores them in local ArtStore, pins the manual override in Convex, and
 * schedules cleanup for any replaced artwork hashes.
 */
import { Buffer } from "node:buffer";

import { Forbidden, Internal, InvalidArgs } from "@lar-media/contracts/errors";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import { Effect, Layer, Option, Result } from "effect";
import type { HttpRouter } from "effect/http";

import type * as CoreCallers from "../../core/core-callers.ts";
import * as CoreSession from "../../core/core-session.ts";
import { commandRoute } from "../../http/command-routes.ts";
import * as MediaConfig from "../../media-config.ts";
import { saveArt } from "../art-store.ts";
import * as MusicArt from "../music-art.ts";
import { validateManualUpload } from "./image-validate.ts";

const DATA_URL_PREFIX = /^data:([^;,]+);base64,/iu;

const ALLOWED_DATA_URL_MIMES: ReadonlySet<string> = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
]);

const BASE64_BODY = /^[A-Za-z0-9+/]*={0,2}$/u;

const decodeImageBase64 = (input: string): Result.Result<Uint8Array, string> => {
  let payload = input.trim();

  if (payload.startsWith("data:")) {
    const match = DATA_URL_PREFIX.exec(payload);

    if (match === null) return Result.fail("Invalid image data URL");

    const mime = (match[1] ?? "").trim().toLowerCase();

    if (!ALLOWED_DATA_URL_MIMES.has(mime)) {
      return Result.fail("Uploaded file must be a JPEG, PNG, or WebP image");
    }

    payload = payload.slice(match[0].length);
  }

  const compact = payload.replaceAll(/\s+/gu, "");

  if (compact.length === 0 || compact.length % 4 !== 0 || !BASE64_BODY.test(compact)) {
    return Result.fail("Image payload is not valid base64");
  }

  const decoded = Buffer.from(compact, "base64");

  return Result.succeed(new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength));
};

/** Registers the `artistArtwork.upload` media command route. */
export const layer: Layer.Layer<
  never,
  never,
  | HttpRouter.HttpRouter
  | CoreCallers.Service
  | CoreSession.Service
  | MediaConfig.Service
  | MusicArt.Service
> = Layer.effectDiscard(
  Effect.gen(function* () {
    const session = yield* CoreSession.Service;
    const config = yield* MediaConfig.Service;
    const art = yield* MusicArt.Service;

    yield* commandRoute(
      "artistArtwork.upload",
      Effect.fn("ArtistArtworkRoutes.upload")(function* ({ artistId, slot, imageBase64 }, caller) {
        const { allowed } = yield* session.call(serverFunctions.musicArtistCanManage, {
          userId: caller.userId,
          artistId,
        });

        if (!allowed) {
          return yield* new Forbidden({
            message: "You do not have permission to edit artwork for this artist",
          });
        }

        const decoded = decodeImageBase64(imageBase64);

        if (Result.isFailure(decoded)) {
          return yield* new InvalidArgs({ message: decoded.failure });
        }

        const validated = validateManualUpload(decoded.success, slot);

        if (Result.isFailure(validated)) {
          return yield* new InvalidArgs({ message: validated.failure });
        }

        const saved = yield* saveArt(config.dataDir, decoded.success).pipe(
          Effect.mapError(() => new Internal({ message: "Could not store uploaded artwork" })),
        );

        if (Option.isNone(saved)) {
          return yield* new InvalidArgs({
            message: "Uploaded file must be a valid JPEG, PNG, or WebP image",
          });
        }

        const artHash = saved.value;

        const { released } = yield* session.call(serverFunctions.musicArtistSetOverride, {
          artistId,
          slot,
          hash: artHash,
        });

        yield* MusicArt.release(art, released);

        return { artHash, slot };
      }),
    );
  }),
);
