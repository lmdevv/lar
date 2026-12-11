import { createServer } from "node:http";

import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { assert, layer } from "@effect/vitest";
import { Forbidden, Unauthenticated } from "@lar-media/contracts/errors";
import { UserId } from "@lar-media/contracts/ids";
import { Context, Effect, FileSystem, Layer, Path, Redacted } from "effect";
import { FetchHttpClient, HttpServer } from "effect/http";

import * as CoreCallers from "../core/core-callers.ts";
import { serve } from "../http/http-server.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import * as FolderRoutes from "./folder-routes.ts";

const CALLERS: ReadonlyMap<string, CoreCallers.Caller> = new Map([
  // An admin's session that holds `admin` and no movies scope, such as an API key made for it.
  [
    "admin-token",
    {
      userId: UserId.make("user_admin"),
      role: "admin",
      scopes: ["account", "admin"],
      deviceId: null,
    },
  ],
  // An admin's session that holds `movies:edit` and not `admin`.
  [
    "editor-token",
    {
      userId: UserId.make("user_editor"),
      role: "admin",
      scopes: ["account", "movies:read", "movies:edit"],
      deviceId: null,
    },
  ],
  [
    "member-token",
    {
      userId: UserId.make("user_member"),
      role: "member",
      scopes: ["account", "movies:read", "movies:play", "movies:edit"],
      deviceId: null,
    },
  ],
]);

/** The core's answer for each token, checked by the media service's own rule, `holds`. */
const authLayer = Layer.succeed(
  CoreCallers.Service,
  CoreCallers.Service.of({
    authorize: (bearer, access) => {
      const found = CALLERS.get(Redacted.value(bearer));

      if (found === undefined) {
        return Effect.fail(new Unauthenticated({ message: "Unknown token" }));
      }

      return CoreCallers.holds(found, access)
        ? Effect.succeed(found)
        : Effect.fail(new Forbidden({ message: `This session lacks ${access}` }));
    },
  }),
);

class Server extends Context.Service<Server, { readonly baseUrl: string; readonly root: string }>()(
  "test/FolderRoutesServer",
) {}

const serverLayer = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "media-folder-routes-" });

    yield* fs.makeDirectory(path.join(root, "Movies"));

    const routes = serve(FolderRoutes.layer).pipe(
      Layer.provide(Layer.mergeAll(authLayer, testConfigLayer({ LIBRARY_ROOTS: root }))),
      Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0, host: "127.0.0.1" })),
    );

    const ready = Layer.effect(
      Server,
      HttpServer.addressFormattedWith((baseUrl) => Effect.succeed(Server.of({ baseUrl, root }))),
    );

    return ready.pipe(Layer.provideMerge(routes));
  }),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)));

const folders = (token: string) =>
  Effect.gen(function* () {
    const { baseUrl } = yield* Server;

    return yield* Effect.promise(() =>
      fetch(`${baseUrl}/api/libraries/folders`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: "{}",
      }),
    );
  });

layer(serverLayer, { timeout: 30_000 })("the folder browser route", (it) => {
  it.effect("lets an owner or admin whose session holds admin list the approved roots", () =>
    Effect.gen(function* () {
      const { root } = yield* Server;
      const response = yield* folders("admin-token");
      const body = yield* Effect.promise(() => response.text());

      assert.strictEqual(response.status, 200, body);
      assert.include(body, root);
    }),
  );

  it.effect("refuses movies:edit without admin, an admin's session or a member's", () =>
    Effect.gen(function* () {
      const editor = yield* folders("editor-token");
      const member = yield* folders("member-token");

      assert.deepStrictEqual([editor.status, member.status], [403, 403]);
    }),
  );
});
