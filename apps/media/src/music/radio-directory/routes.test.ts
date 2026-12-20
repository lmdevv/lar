import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { NotFound } from "@lar-media/contracts/errors";
import * as FakeConvex from "@lar-media/sdk/testing/fake-convex";
import { Effect, Layer, type Schema } from "effect";
import { HttpRouter } from "effect/http";

import * as CoreCallers from "../../core/core-callers.ts";
import * as MediaTools from "../../media/media-tools.ts";
import { testConfigLayer } from "../../testing/test-config.ts";
import { localUpstream } from "../radio/testing.ts";
import * as Directory from "./provider.ts";
import * as Routes from "./routes.ts";

const stationuuid = "ffc0d701-f43b-4232-8be6-f7ff72add8ef";

const entry = {
  stationuuid,
  name: "Jazz Radio",
  homepageUrl: null,
  faviconUrl: null,
  country: "Germany",
  countryCode: "DE",
  language: "german",
  codec: "MP3",
  bitrate: 128,
  isHls: false,
  tags: ["jazz"],
};

const station = { ...entry, streamUrl: "https://radio.example/live" };

const create = "music/radio:create";

const start = Effect.fnUntraced(function* (scopes: ReadonlyArray<string>, canCreate: boolean) {
  const core = yield* FakeConvex.make;
  yield* core.reply(
    "core/auth/sessions:current",
    FakeConvex.Reply.Success({
      value: { userId: "listener", sessionId: "session", role: "member", scopes, device: null },
    }),
  );

  if (canCreate) {
    yield* core.reply(create, FakeConvex.Reply.Success({ value: { stationId: "saved" } }));
  }

  const directory = Layer.succeed(
    Directory.Service,
    Directory.Service.of({
      search: ({ query }) => Effect.succeed(query === "Jazz" ? [station] : []),
      facets: ({ facet }) =>
        Effect.succeed([{ value: facet === "country" ? "Germany" : "jazz", count: 1 }]),
      resolve: (id) =>
        id === stationuuid
          ? Effect.succeed(station)
          : Effect.fail(new NotFound({ message: "Unknown station" })),
      reportClick: () => Effect.die("Browsing must not report a play"),
    }),
  );

  const routes = Routes.layer(core.url, canCreate).pipe(
    Layer.provide([
      CoreCallers.layer(core.url),
      directory,
      localUpstream,
      NodeServices.layer,
      MediaTools.layer.pipe(Layer.provide(testConfigLayer({}))),
    ]),
  );

  const app = HttpRouter.toWebHandler(routes, { disableLogger: true });
  yield* Effect.addFinalizer(() => Effect.promise(app.dispose));

  const post = (command: string, args: Schema.JsonObject, token = "listener-token") =>
    Effect.promise(async () => {
      const response = await app.handler(
        new Request(`https://lar.test/api/radio/directory/${command}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(args),
        }),
      );

      const body: unknown =
        response.headers.get("content-type")?.includes("application/json") === true
          ? await response.json()
          : null;

      return { status: response.status, body };
    });

  return { core, post };
});

describe("radio directory commands", () => {
  it.effect("returns public metadata and counts without stream addresses", () =>
    Effect.gen(function* () {
      const { post } = yield* start(["music:read"], false);
      assert.deepStrictEqual(yield* post("search", { query: "Jazz" }), {
        status: 200,
        body: [entry],
      });
      assert.deepStrictEqual(yield* post("facets", { facet: "country" }), {
        status: 200,
        body: [{ value: "Germany", count: 1 }],
      });
      assert.deepStrictEqual(yield* post("resolve", { stationuuid }), { status: 200, body: entry });
      assert.strictEqual(
        (yield* post("resolve", { stationuuid: "ffc0d701-f43b-4232-8be6-f7ff72add8ee" })).status,
        404,
      );
      assert.strictEqual((yield* post("search", { limit: 101 })).status, 400);
      assert.strictEqual((yield* post("facets", { facet: "url" })).status, 400);
    }),
  );

  it.effect("serves artwork only for known station IDs and authorized music readers", () =>
    Effect.gen(function* () {
      const { post } = yield* start(["music:read"], false);
      assert.deepStrictEqual(yield* post("artwork", { stationuuid, url: "https://ignored.test" }), {
        status: 200,
        body: null,
      });
      assert.strictEqual((yield* post("artwork", { stationuuid }, "")).status, 401);
      assert.strictEqual((yield* post("artwork", { stationuuid: "http://localhost" })).status, 400);
      assert.strictEqual(
        (yield* post("artwork", { stationuuid: "ffc0d701-f43b-4232-8be6-f7ff72add8ee" })).status,
        404,
      );
      const viewer = yield* start(["movies:read"], false);
      assert.strictEqual((yield* viewer.post("artwork", { stationuuid })).status, 403);
    }),
  );

  it.effect("registers only reads when the core has no station creation command", () =>
    Effect.gen(function* () {
      const { core, post } = yield* start(["music:read", "music:edit"], false);
      assert.strictEqual((yield* post("resolve", { stationuuid })).status, 200);
      assert.strictEqual((yield* post("preview", { stationuuid })).status, 404);
      assert.strictEqual((yield* post("save", { stationuuid })).status, 404);
      assert.deepStrictEqual(yield* core.requestsTo(create), []);
    }),
  );

  it.effect(
    "creates previews and saves with the caller's credentials and the directory's address",
    () =>
      Effect.gen(function* () {
        const { core, post } = yield* start(["music:edit"], true);
        const created = { status: 200, body: { stationId: "saved" } };
        assert.deepStrictEqual(yield* post("preview", { stationuuid, shared: true }), created);
        assert.deepStrictEqual(
          yield* post("save", { stationuuid, url: "http://localhost", preview: true }),
          created,
        );
        assert.deepStrictEqual(yield* post("save", { stationuuid, shared: true }), created);
        const calls = yield* core.requestsTo(create);
        const args = { name: entry.name, url: station.streamUrl, stationuuid };
        assert.deepStrictEqual(
          calls.map((call) => call.args),
          [
            { ...args, preview: true },
            { ...args, shared: false },
            { ...args, shared: true },
          ],
        );

        for (const call of calls) {
          assert.strictEqual(call.authorization, "Bearer listener-token");
          assert.strictEqual(call.kind, "mutation");
        }

        yield* core.reply(
          create,
          FakeConvex.Reply.Failure({ code: "forbidden", message: "Restricted account" }),
        );
        assert.strictEqual((yield* post("save", { stationuuid })).status, 403);
      }),
  );

  it.effect("enforces music scopes and never creates a station from an invalid identifier", () =>
    Effect.gen(function* () {
      const reader = yield* start(["music:read"], true);
      assert.strictEqual((yield* reader.post("save", { stationuuid })).status, 403);
      assert.strictEqual((yield* reader.post("preview", { stationuuid })).status, 403);
      assert.strictEqual((yield* reader.post("search", {}, "")).status, 401);
      assert.deepStrictEqual(yield* reader.core.requestsTo(create), []);
      const editor = yield* start(["movies:read", "music:edit"], true);
      assert.strictEqual((yield* editor.post("search", {})).status, 403);
      assert.strictEqual(
        (yield* editor.post("save", { stationuuid: "http://localhost" })).status,
        400,
      );
      assert.strictEqual(
        (yield* editor.post("preview", { stationuuid: "ffc0d701-f43b-4232-8be6-f7ff72add8ee" }))
          .status,
        404,
      );
      assert.deepStrictEqual(yield* editor.core.requestsTo(create), []);
    }),
  );
});
