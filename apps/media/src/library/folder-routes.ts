import { Layer, Effect } from "effect";
import type { FileSystem, Path } from "effect";
import type { HttpRouter } from "effect/http";

import type * as CoreCallers from "../core/core-callers.ts";
import { commandRoute } from "../http/command-routes.ts";
import type * as MediaConfig from "../media-config.ts";
import * as ServerFolders from "./server-folders.ts";

/**
 * Adds the folder browser route. Its command's `admin` access lets only an owner or admin whose
 * session holds the `admin` scope in.
 */
export const layer: Layer.Layer<
  never,
  never,
  | HttpRouter.HttpRouter
  | CoreCallers.Service
  | MediaConfig.Service
  | FileSystem.FileSystem
  | Path.Path
> = Layer.effectDiscard(
  Effect.gen(function* () {
    const context = yield* Effect.context<
      MediaConfig.Service | FileSystem.FileSystem | Path.Path
    >();

    yield* commandRoute("libraries.folders", ({ path }) =>
      ServerFolders.list(path).pipe(Effect.provideContext(context)),
    );
  }),
);
