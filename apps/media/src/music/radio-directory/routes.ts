import { Internal } from "@lar-media/contracts/errors";
import { mediaCommands } from "@lar-media/contracts/media-commands";
import type { DirectoryStation } from "@lar-media/contracts/models/radio-directory";
import { canCreateRadioStation } from "@lar-media/tools/commands";
import { Effect, Layer, type Redacted, Schema } from "effect";

import * as CoreCallers from "../../core/core-callers.ts";
import { commandRoute } from "../../http/command-routes.ts";
import * as Artwork from "./artwork.ts";
import * as Directory from "./provider.ts";

const decodeCreated = Schema.decodeUnknownEffect(mediaCommands["radioDirectory.save"].result);

const publicEntry = ({ streamUrl: _streamUrl, ...entry }: DirectoryStation) => entry;

/** Search and resolve return metadata. Preview and save create stations as the signed-in listener. */
export const layer = (coreUrl: string, canCreate = canCreateRadioStation) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const directory = yield* Directory.Service;
      const artwork = yield* Artwork.make;

      yield* commandRoute("radioDirectory.artwork", ({ stationuuid }) =>
        directory
          .resolve(stationuuid)
          .pipe(
            Effect.flatMap(({ faviconUrl }) =>
              faviconUrl === null ? Effect.succeed(null) : artwork(faviconUrl),
            ),
          ),
      );
      yield* commandRoute("radioDirectory.search", (args) =>
        directory.search(args).pipe(Effect.map((stations) => stations.map(publicEntry))),
      );
      yield* commandRoute("radioDirectory.facets", (args) => directory.facets(args));
      yield* commandRoute("radioDirectory.resolve", ({ stationuuid }) =>
        directory.resolve(stationuuid).pipe(Effect.map(publicEntry)),
      );

      if (!canCreate) return;

      const create = Effect.fn("RadioDirectory.create")(function* (
        bearer: Redacted.Redacted,
        stationuuid: string,
        options: { readonly preview: true } | { readonly shared: boolean },
      ) {
        const station = yield* directory.resolve(stationuuid);

        const result = yield* CoreCallers.callAs(
          coreUrl,
          bearer,
          "mutation",
          "music/radio:create",
          {
            name: station.name,
            url: station.streamUrl,
            stationuuid: station.stationuuid,
            ...options,
          },
        );

        return yield* decodeCreated(result).pipe(
          Effect.mapError(
            () => new Internal({ message: "The core returned an invalid radio station ID" }),
          ),
        );
      });

      yield* commandRoute("radioDirectory.preview", ({ stationuuid }, _caller, bearer) =>
        create(bearer, stationuuid, { preview: true }),
      );
      yield* commandRoute("radioDirectory.save", ({ stationuuid, shared }, _caller, bearer) =>
        create(bearer, stationuuid, { shared: shared ?? false }),
      );
    }),
  );
