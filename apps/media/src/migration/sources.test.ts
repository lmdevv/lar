import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";

import { MediaFileId } from "@lar-media/contracts/ids";
import { Bytes, EpochMillis, Milliseconds } from "@lar-media/contracts/units";
import type { MigrationCredentials } from "@lar-media/contracts/models/migration";
import { assert, layer } from "@effect/vitest";
import { Effect, Layer, Predicate, Redacted, Schema, type Scope } from "effect";

import type { SegmentTarget, SourceError, SourceSession } from "./source-plugin.ts";
import {
  failureReasonOf,
  SourceAuthFailed,
  SourceHostLookup,
  SourceRequestDenied,
  SourceUnreachable,
  validateSourceUrl,
} from "./source-plugin.ts";
import { openSource } from "./sources.ts";
import {
  FIXTURE_API_KEY,
  fixturePassword,
  jellyfinIdentity,
  jellyfinRecording,
  startJellyfinFixture,
} from "./testing/jellyfin-fixture.ts";
import {
  FIXTURE_PLEX_TOKEN,
  FIXTURE_SHARED_TOKEN,
  startPlexFixture,
} from "./testing/plex-fixture.ts";
import type { RecordedServer } from "./testing/recorded-server.ts";
import { startRecordedServer } from "./testing/recorded-server.ts";

const token = (value: string): MigrationCredentials => ({
  kind: "token",
  token: Redacted.make(value),
});

const password = (username: string, value: string): MigrationCredentials => ({
  kind: "password",
  username,
  password: Redacted.make(value),
});

const withServer = <A, E, R>(
  start: () => Promise<RecordedServer>,
  use: (server: RecordedServer) => Effect.Effect<A, E, R | Scope.Scope>,
) =>
  Effect.acquireUseRelease(
    Effect.promise(start),
    (server) => Effect.scoped(use(server)),
    (server) => Effect.promise(server.close),
  );

const readAll = (session: SourceSession) =>
  Effect.all({
    items: session.items,
    collections: session.collections,
    states: Effect.forEach(session.users, (user) =>
      session.userStates(user).pipe(Effect.map((states) => [user.name, states] as const)),
    ),
  });

const reason = <A, R>(effect: Effect.Effect<A, SourceError, R>) =>
  effect.pipe(Effect.flip, Effect.map(failureReasonOf));

const refusal = (source: "jellyfin" | "plex", url: string, credentials: MigrationCredentials) =>
  reason(Effect.scoped(openSource(source, { url, credentials })));

const { ids } = jellyfinRecording;

const target = (itemId: string): SegmentTarget => ({
  itemId,
  sourcePath: `/source/${itemId}.mkv`,
  file: {
    fileId: MediaFileId.make(itemId),
    path: `/local/${itemId}.mkv`,
    durationMs: Milliseconds.make(120_000),
    mtimeMs: EpochMillis.make(1),
    sizeBytes: Bytes.make(1),
  },
});

const decodeObject = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));

const withInfo = (body: Schema.Json) => () =>
  startRecordedServer(
    { ...jellyfinRecording.recordings, "-|GET /System/Info/Public": { status: 200, body } },
    jellyfinIdentity,
  );

const decodeName = Schema.decodeUnknownSync(Schema.Struct({ Name: Schema.String }));

const decodeUsers = Schema.decodeUnknownSync(
  Schema.Array(Schema.Record(Schema.String, Schema.Json)),
);

const withPolicies =
  (policy: (name: string, recorded: Readonly<Record<string, Schema.Json>>) => Schema.Json) =>
  () => {
    const recorded = jellyfinRecording.recordings["apikey|GET /Users"];

    if (recorded === undefined) throw new Error("The recording has no GET /Users");

    const body = decodeUsers(recorded.body).map((user) =>
      Object.fromEntries(
        Object.entries(user).map(([key, value]) => [
          key,
          key === "Policy" ? policy(decodeName(user).Name, decodeObject(value)) : value,
        ]),
      ),
    );

    return startRecordedServer(
      { ...jellyfinRecording.recordings, "apikey|GET /Users": { status: 200, body } },
      jellyfinIdentity,
    );
  };

const dashed = (id: string): string =>
  [id.slice(0, 8), id.slice(8, 12), id.slice(12, 16), id.slice(16, 20), id.slice(20)].join("-");

const failingLookup = async () => {
  throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
};

const emptyLookup = async () => [];

const convexHostLookup = async (hostname: string) => {
  if (hostname === "convex-backend" || hostname === "convex-alias.internal") {
    return [{ address: "10.0.0.5", family: 4 }] as const;
  }

  if (hostname === "convex-mapped-alias.internal") {
    return [{ address: "::ffff:10.0.0.5", family: 6 }] as const;
  }

  return [];
};

const throwingConvexLookup = async (hostname: string) => {
  if (hostname === "unresolvable-convex.invalid") {
    throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
  }

  if (hostname === "target-alias.internal") {
    return [{ address: "10.0.0.5", family: 4 }] as const;
  }

  return [];
};

const emptyConvexLookup = async (hostname: string) => {
  if (hostname === "unresolvable-convex.invalid") return [];

  if (hostname === "target-alias.internal") {
    return [{ address: "10.0.0.5", family: 4 }] as const;
  }

  return [];
};

const refusedKey = (server: RecordedServer) =>
  refusal("jellyfin", server.url, token(FIXTURE_API_KEY));

layer(Layer.empty, { excludeTestServices: true })(
  "Jellyfin plugin (recorded from Jellyfin 12.2)",
  (it) => {
    it.effect("converts Jellyfin ticks and leaves malformed or unavailable markers out", () =>
      withServer(
        () =>
          startRecordedServer(
            {
              ...jellyfinRecording.recordings,
              "apikey|GET /MediaSegments/abc": {
                status: 200,
                body: {
                  Items: [
                    { ItemId: "abc", Type: "Intro", StartTicks: 0, EndTicks: 300_000_000 },
                    { Type: "Outro", StartTicks: 900_000_000, EndTicks: 1_200_000_000 },
                    { Type: "Recap", StartTicks: "bad", EndTicks: 800_000_000 },
                    { Type: "Unknown", StartTicks: 400_000_000, EndTicks: 800_000_000 },
                    {
                      ItemId: "def",
                      Type: "Preview",
                      StartTicks: 400_000_000,
                      EndTicks: 800_000_000,
                    },
                  ],
                },
              },
            },
            jellyfinIdentity,
          ),
        (server) =>
          Effect.gen(function* () {
            const session = yield* openSource("jellyfin", {
              url: server.url,
              credentials: token(FIXTURE_API_KEY),
            });

            assert.strictEqual(
              (yield* session.items).find((item) => item.itemId === ids["bigBuck"])?.durationMs,
              12_000,
            );
            const markers = yield* session.segments([target("abc"), target("missing")]);

            assert.deepStrictEqual(markers.get("abc"), [
              { source: "jellyfin", confidence: 0.95, kind: "intro", startMs: 0, endMs: 30_000 },
              {
                source: "jellyfin",
                confidence: 0.95,
                kind: "credits",
                startMs: 90_000,
                endMs: 120_000,
                final: true,
              },
            ]);
            assert.deepStrictEqual(markers.get("missing"), []);
          }),
      ),
    );

    it.effect("reads users, libraries, items, watch state, collections, and locked fields", () =>
      withServer(startJellyfinFixture, (server) =>
        Effect.gen(function* () {
          const session = yield* openSource("jellyfin", {
            url: server.url,
            credentials: token(FIXTURE_API_KEY),
          });

          assert.strictEqual(session.server.version, jellyfinRecording.version);
          assert.deepStrictEqual(
            session.users.map((user) => [user.name, user.isAdmin, user.history]),
            [
              ["admin", true, "full"],
              ["bob", false, "full"],
            ],
          );
          assert.deepStrictEqual(
            session.libraries.map((library) => [
              library.name,
              library.kind,
              library.paths,
              library.access,
            ]),
            [
              ["Shows", "shows", ["/media/shows"], { kind: "everyone" }],
              ["Movies", "movies", ["/media/movies"], { kind: "everyone" }],
              ["Collections", "other", ["/config/data/collections"], { kind: "everyone" }],
            ],
          );

          const { items, collections, states } = yield* readAll(session);

          assert.strictEqual(items.filter((item) => item.kind === "movie").length, 4);
          assert.strictEqual(items.filter((item) => item.kind === "episode").length, 6);

          const bigBuck = items.find((item) => item.itemId === ids["bigBuck"]);

          assert.deepStrictEqual(bigBuck?.ids, { tmdb: "10378", imdb: "tt1254207", tvdb: null });
          assert.deepStrictEqual(bigBuck?.paths, [
            "/media/movies/Big Buck Fixture (2008)/Big Buck Fixture (2008).mp4",
          ]);
          assert.strictEqual(bigBuck?.overrides.name, "Big Buck Fixture (Director's Cut)");
          assert.strictEqual(bigBuck?.overrides.sortName, "Fixture, Big Buck");

          const pilot = items.find((item) => item.itemId === ids["pilot"]);

          assert.deepStrictEqual(
            [pilot?.seriesId, pilot?.seasonNumber, pilot?.episodeNumber],
            [ids["show"], 1, 1],
          );

          const [admin, bob] = states;

          assert.deepStrictEqual(
            admin?.[1].map((state) => [
              state.itemId,
              state.played,
              state.positionMs,
              state.favorite,
            ]),
            [
              [ids["bigBuck"], true, 0, false],
              [ids["remux"], false, 6000, false],
              [ids["show"], false, 0, true],
            ],
          );
          assert.deepStrictEqual(
            bob?.[1].map((state) => [state.itemId, state.played]),
            [[ids["pilot"], true]],
          );
          assert.deepStrictEqual(collections, [
            {
              collectionId: ids["boxSet"] ?? "",
              name: "Fixture Box",
              sortName: null,
              itemIds: [ids["bigBuck"] ?? "", ids["remux"] ?? ""],
            },
          ]);
          assert.isTrue(
            server.requests.every(
              (request) =>
                request.method === "GET" ||
                (request.method === "POST" && request.path === "/Users/AuthenticateByName"),
            ),
          );
        }),
      ),
    );

    it.effect("shares a library with the users whose policies enable its folder", () =>
      Effect.gen(function* () {
        const libraries = yield* withServer(startJellyfinFixture, (server) =>
          openSource("jellyfin", { url: server.url, credentials: token(FIXTURE_API_KEY) }).pipe(
            Effect.map((session) => session.libraries),
          ),
        );

        const movies = libraries.find((library) => library.name === "Movies")?.libraryId ?? "";

        const restricted = withPolicies((name, recorded) =>
          name === "bob"
            ? { ...recorded, EnableAllFolders: false, EnabledFolders: [dashed(movies)] }
            : recorded,
        );

        const session = yield* withServer(restricted, (server) =>
          openSource("jellyfin", { url: server.url, credentials: token(FIXTURE_API_KEY) }),
        );

        const admin = session.users.find((user) => user.name === "admin")?.userId ?? "";

        assert.deepStrictEqual(
          session.libraries.map((library) => [library.name, library.access]),
          [
            ["Shows", { kind: "users", userIds: [admin] }],
            ["Movies", { kind: "everyone" }],
            ["Collections", { kind: "users", userIds: [admin] }],
          ],
        );
        assert.notStrictEqual(admin, "");
      }),
    );

    it.effect("says nothing about access when the server has no active users", () =>
      withServer(
        withPolicies((_name, recorded) => ({ ...recorded, IsDisabled: true })),
        (server) =>
          Effect.gen(function* () {
            const session = yield* openSource("jellyfin", {
              url: server.url,
              credentials: token(FIXTURE_API_KEY),
            });

            assert.deepStrictEqual(session.users, []);
            assert.deepStrictEqual(
              session.libraries.map((library) => library.access),
              [{ kind: "unknown" }, { kind: "unknown" }, { kind: "unknown" }],
            );
          }),
      ),
    );

    it.effect("signs in with an administrator's password", () =>
      withServer(startJellyfinFixture, (server) =>
        Effect.gen(function* () {
          const session = yield* openSource("jellyfin", {
            url: server.url,
            credentials: password("admin", fixturePassword("admin")),
          });

          assert.strictEqual(session.users.length, 2);
          assert.isTrue(server.requests.some((request) => request.method === "POST"));
        }),
      ),
    );

    it.effect("reports why it could not connect", () =>
      withServer(startJellyfinFixture, (server) =>
        Effect.gen(function* () {
          const open = (credentials: MigrationCredentials) =>
            refusal("jellyfin", server.url, credentials);

          assert.strictEqual(yield* open(token("wrong")), "auth_failed");
          assert.strictEqual(yield* open(password("admin", "wrong")), "auth_failed");
          assert.strictEqual(yield* open(password("bob", fixturePassword("bob"))), "not_admin");

          assert.strictEqual(
            yield* refusal("jellyfin", "http://127.0.0.1:1", token(FIXTURE_API_KEY)),
            "unreachable",
          );
        }),
      ),
    );

    it.effect("refuses servers older than 10.8 and answers that are not Jellyfin's", () =>
      Effect.gen(function* () {
        const info = jellyfinRecording.recordings["-|GET /System/Info/Public"];

        const old = { ...decodeObject(info?.body), version: "10.7.7" };

        assert.strictEqual(yield* withServer(withInfo(old), refusedKey), "version_unsupported");

        assert.strictEqual(
          yield* withServer(withInfo({ hello: 1 }), refusedKey),
          "unexpected_response",
        );
      }),
    );
  },
);

layer(Layer.empty, { excludeTestServices: true })(
  "Plex plugin (written from the Plex API documentation)",
  (it) => {
    it.effect("reads Plex markers in a batch and protects the scene between credit blocks", () =>
      withServer(
        () =>
          startPlexFixture({
            "owner|GET /library/metadata/1,2,3,4?includemarkers=1": {
              status: 200,
              body: {
                MediaContainer: {
                  Metadata: [
                    {
                      ratingKey: "1",
                      duration: 120_000,
                      Media: [{ Part: [{ file: "/source/1.mkv" }] }],
                      Marker: [
                        { type: "recap", startTimeOffset: 0, endTimeOffset: 10_000 },
                        { type: "commercial", startTimeOffset: 40_000, endTimeOffset: 50_000 },
                        {
                          type: "credits",
                          startTimeOffset: 80_000,
                          endTimeOffset: 90_000,
                          final: 0,
                        },
                        {
                          type: "credits",
                          startTimeOffset: 100_000,
                          endTimeOffset: 120_000,
                          final: true,
                        },
                        { type: "intro", startTimeOffset: 5 },
                      ],
                    },
                    ...["2", "3", "4"].map((ratingKey) => ({
                      ratingKey,
                      duration: ratingKey === "3" ? 150_000 : 120_000,
                      Media: [
                        {
                          Part: [
                            { file: ratingKey === "2" ? "/wrong.mkv" : `/source/${ratingKey}.mkv` },
                          ],
                        },
                      ],
                      Marker: [
                        { type: "preview", startTimeOffset: 90_000, endTimeOffset: 110_000 },
                      ],
                    })),
                  ],
                },
              },
            },
          }),
        (server) =>
          Effect.gen(function* () {
            const session = yield* openSource("plex", {
              url: server.url,
              credentials: token(FIXTURE_PLEX_TOKEN),
            });

            const result = yield* session.segments(["1", "2", "3", "4"].map(target));

            assert.deepStrictEqual(result.get("1"), [
              { kind: "recap", startMs: 0, endMs: 10_000, source: "plex", confidence: 0.95 },
              {
                kind: "commercial",
                startMs: 40_000,
                endMs: 50_000,
                source: "plex",
                confidence: 0.95,
              },
              {
                kind: "credits",
                startMs: 80_000,
                endMs: 90_000,
                source: "plex",
                confidence: 0.95,
                final: false,
              },
              {
                kind: "credits",
                startMs: 100_000,
                endMs: 120_000,
                source: "plex",
                confidence: 0.95,
                final: true,
              },
            ]);
            assert.isFalse(result.has("2"));
            assert.isFalse(result.has("3"));
            assert.strictEqual(result.get("4")?.[0]?.kind, "preview");
            assert.strictEqual((yield* session.segments([target("5")])).size, 0);
          }),
      ),
    );

    it.effect(
      "reads libraries, items, the owner's state, other accounts' plays, and collections",
      () =>
        withServer(
          () => startPlexFixture(),
          (server) =>
            Effect.gen(function* () {
              const session = yield* openSource("plex", {
                url: server.url,
                credentials: token(FIXTURE_PLEX_TOKEN),
              });

              assert.deepStrictEqual(session.server, {
                serverId: "fixture-machine-id",
                name: "Fixture Plex",
                version: "1.41.3.9314-a0bfb8370",
              });
              assert.deepStrictEqual(
                session.users.map((user) => [user.userId, user.name, user.history]),
                [
                  ["1", "Admin", "full"],
                  ["2", "bob", "plays"],
                ],
              );
              assert.deepStrictEqual(
                session.libraries.map((library) => [library.name, library.kind, library.access]),
                [
                  ["Movies", "movies", { kind: "unknown" }],
                  ["TV Shows", "shows", { kind: "unknown" }],
                  ["Music", "other", { kind: "unknown" }],
                ],
              );

              const { items, collections, states } = yield* readAll(session);
              const bigBuck = items.find((item) => item.itemId === "101");

              assert.deepStrictEqual(bigBuck?.ids, {
                tmdb: "10378",
                imdb: "tt1254207",
                tvdb: null,
              });
              assert.deepStrictEqual(bigBuck?.overrides, {
                sortName: "Fixture, Big Buck",
                overview: "A rabbit & a test pattern.",
              });
              assert.deepStrictEqual(
                items.filter((item) => item.kind === "episode").map((item) => item.seriesId),
                ["201", "201", "201"],
              );
              assert.deepStrictEqual(items.find((item) => item.kind === "series")?.paths, [
                "/data/shows/Fixture Show (2021)",
              ]);

              const [owner, bob] = states;

              assert.deepStrictEqual(
                owner?.[1].map((state) => [
                  state.itemId,
                  state.played,
                  state.positionMs,
                  state.playCount,
                ]),
                [
                  ["101", true, 0, 2],
                  ["102", false, 6000, 0],
                  ["301", true, 0, 1],
                ],
              );
              assert.deepStrictEqual(
                bob?.[1].map((state) => [state.itemId, state.playCount, state.lastPlayedAt]),
                [
                  ["301", 2, 1_790_700_000_000],
                  ["102", 1, 1_790_650_000_000],
                ],
              );
              assert.deepStrictEqual(collections, [
                {
                  collectionId: "901",
                  name: "Fixture Box",
                  sortName: null,
                  itemIds: ["101", "104"],
                },
              ]);
              assert.isTrue(server.requests.every((request) => request.method === "GET"));
            }),
        ),
    );

    it.effect("reports why it could not connect", () =>
      withServer(
        () => startPlexFixture(),
        (server) =>
          Effect.gen(function* () {
            assert.strictEqual(yield* refusal("plex", server.url, token("wrong")), "auth_failed");

            assert.strictEqual(
              yield* refusal("plex", server.url, token(FIXTURE_SHARED_TOKEN)),
              "not_admin",
            );

            assert.strictEqual(
              yield* refusal("plex", server.url, password("admin", "secret")),
              "auth_failed",
            );
          }),
      ),
    );

    it.effect("refuses servers without provider IDs in listings", () =>
      withServer(
        () =>
          startPlexFixture({
            "owner|GET /identity": {
              status: 200,
              body: { MediaContainer: { machineIdentifier: "old", version: "1.19.5.3112" } },
            },
          }),
        (server) =>
          refusal("plex", server.url, token(FIXTURE_PLEX_TOKEN)).pipe(
            Effect.map((found) => assert.strictEqual(found, "version_unsupported")),
          ),
      ),
    );
  },
);

layer(Layer.empty, { excludeTestServices: true })("Migration target URL validation", (it) => {
  it.effect("rejects cloud metadata addresses and hostnames before issuing requests", () =>
    Effect.gen(function* () {
      const blocked = [
        "http://169.254.169.254/latest/meta-data",
        "http://169.254.0.1:8096",
        "http://[::ffff:169.254.169.254]",
        "http://[fe80::1]:8096",
        "http://[febf::1]",
        "http://[fd00:ec2::254]/latest/meta-data",
        "http://metadata.google.internal/computeMetadata/v1",
        "http://metadata.google.internal.",
        "http://metadata.goog",
        "http://sub.metadata.goog",
      ];

      for (const url of blocked) {
        for (const source of ["jellyfin", "plex"] as const) {
          const error = yield* Effect.scoped(
            openSource(source, {
              url,
              credentials: token("secret"),
            }),
          ).pipe(Effect.flip);

          assert.instanceOf(error, SourceRequestDenied, `${source} ${url}`);
        }
      }
    }),
  );

  it.effect("rejects Lar's own Convex origins while allowing ordinary local and LAN hosts", () =>
    withServer(startJellyfinFixture, (server) =>
      Effect.gen(function* () {
        for (const url of [
          "http://127.0.0.1:3210",
          "http://localhost:3210",
          "http://[::1]:3211",
          "http://[::ffff:127.0.0.1]:3210",
        ]) {
          const error = yield* openSource("jellyfin", {
            url,
            credentials: token(FIXTURE_API_KEY),
          }).pipe(Effect.flip);

          assert.instanceOf(error, SourceRequestDenied, url);
        }

        const blockedByOption = yield* openSource("jellyfin", {
          url: server.url,
          credentials: token(FIXTURE_API_KEY),
          blockedOrigins: [server.url],
        }).pipe(Effect.flip);

        assert.instanceOf(blockedByOption, SourceRequestDenied);
        assert.deepStrictEqual(server.requests, []);

        const previousConvexUrl = process.env["CONVEX_URL"];
        const previousSiteUrl = process.env["CONVEX_SITE_URL"];

        try {
          process.env["CONVEX_URL"] = server.url;
          delete process.env["CONVEX_SITE_URL"];

          const blockedByEnv = yield* openSource("plex", {
            url: server.url,
            credentials: token(FIXTURE_PLEX_TOKEN),
          }).pipe(Effect.flip);

          assert.instanceOf(blockedByEnv, SourceRequestDenied);
          assert.deepStrictEqual(server.requests, []);

          delete process.env["CONVEX_URL"];
          process.env["CONVEX_SITE_URL"] = server.url;

          const blockedBySiteEnv = yield* openSource("jellyfin", {
            url: server.url.replace("127.0.0.1", "localhost"),
            credentials: token(FIXTURE_API_KEY),
          }).pipe(Effect.flip);

          assert.instanceOf(blockedBySiteEnv, SourceRequestDenied);
          assert.deepStrictEqual(server.requests, []);

          const blockedByIpv4MappedEnv = yield* openSource("jellyfin", {
            url: server.url.replace("127.0.0.1", "[::ffff:127.0.0.1]"),
            credentials: token(FIXTURE_API_KEY),
          }).pipe(Effect.flip);

          assert.instanceOf(blockedByIpv4MappedEnv, SourceRequestDenied);
          assert.deepStrictEqual(server.requests, []);

          process.env["CONVEX_URL"] = "http://10.0.0.5:4567";
          delete process.env["CONVEX_SITE_URL"];

          const blockedByMappedLanConvex = yield* openSource("plex", {
            url: "http://[::ffff:10.0.0.5]:4567",
            credentials: token(FIXTURE_PLEX_TOKEN),
          }).pipe(Effect.flip);

          assert.instanceOf(blockedByMappedLanConvex, SourceRequestDenied);

          const blockedByMappedDnsConvex = yield* openSource("jellyfin", {
            url: "http://convex-alias.example:4567",
            credentials: token(FIXTURE_API_KEY),
          }).pipe(
            Effect.provideService(SourceHostLookup, async () => [
              { address: "::ffff:10.0.0.5", family: 6 },
            ]),
            Effect.flip,
          );

          assert.instanceOf(blockedByMappedDnsConvex, SourceRequestDenied);

          process.env["CONVEX_URL"] = "http://convex-backend:3210";
          delete process.env["CONVEX_SITE_URL"];

          const blockedByConvexIp = yield* openSource("jellyfin", {
            url: "http://10.0.0.5:3210",
            credentials: token(FIXTURE_API_KEY),
          }).pipe(Effect.provideService(SourceHostLookup, convexHostLookup), Effect.flip);

          assert.instanceOf(blockedByConvexIp, SourceRequestDenied);

          const blockedByConvexMappedIp = yield* openSource("plex", {
            url: "http://[::ffff:10.0.0.5]:3210",
            credentials: token(FIXTURE_PLEX_TOKEN),
          }).pipe(Effect.provideService(SourceHostLookup, convexHostLookup), Effect.flip);

          assert.instanceOf(blockedByConvexMappedIp, SourceRequestDenied);

          const blockedByConvexAlias = yield* openSource("jellyfin", {
            url: "http://convex-alias.internal:3210",
            credentials: token(FIXTURE_API_KEY),
          }).pipe(Effect.provideService(SourceHostLookup, convexHostLookup), Effect.flip);

          assert.instanceOf(blockedByConvexAlias, SourceRequestDenied);

          const blockedByConvexMappedAlias = yield* openSource("plex", {
            url: "http://convex-mapped-alias.internal:3210",
            credentials: token(FIXTURE_PLEX_TOKEN),
          }).pipe(Effect.provideService(SourceHostLookup, convexHostLookup), Effect.flip);

          assert.instanceOf(blockedByConvexMappedAlias, SourceRequestDenied);

          const allowedDifferentPort = yield* validateSourceUrl(
            "jellyfin",
            "http://10.0.0.5:8096",
          ).pipe(Effect.provideService(SourceHostLookup, convexHostLookup));

          assert.strictEqual(allowedDifferentPort.host, "10.0.0.5:8096");
        } finally {
          if (previousConvexUrl === undefined) delete process.env["CONVEX_URL"];
          else process.env["CONVEX_URL"] = previousConvexUrl;

          if (previousSiteUrl === undefined) delete process.env["CONVEX_SITE_URL"];
          else process.env["CONVEX_SITE_URL"] = previousSiteUrl;
        }

        const lan = yield* validateSourceUrl("jellyfin", "http://192.168.1.50:8096");

        assert.strictEqual(lan.host, "192.168.1.50:8096");

        const session = yield* openSource("jellyfin", {
          url: server.url,
          credentials: token(FIXTURE_API_KEY),
        });

        assert.strictEqual(session.server.version, jellyfinRecording.version);
        assert.isAbove(server.requests.length, 0);
      }),
    ),
  );

  it.effect("fails closed with SourceUnreachable when DNS resolution fails", () =>
    Effect.gen(function* () {
      const validatedError = yield* validateSourceUrl(
        "jellyfin",
        "http://unresolvable.invalid:8096",
      ).pipe(Effect.provideService(SourceHostLookup, failingLookup), Effect.flip);

      assert.instanceOf(validatedError, SourceUnreachable);

      const openError = yield* Effect.scoped(
        openSource("jellyfin", {
          url: "http://unresolvable.invalid:8096",
          credentials: token(FIXTURE_API_KEY),
        }),
      ).pipe(Effect.provideService(SourceHostLookup, failingLookup), Effect.flip);

      assert.instanceOf(openError, SourceUnreachable);
      assert.strictEqual(failureReasonOf(openError), "unreachable");

      const emptyError = yield* validateSourceUrl("plex", "http://empty-dns.invalid:32400").pipe(
        Effect.provideService(SourceHostLookup, emptyLookup),
        Effect.flip,
      );

      assert.instanceOf(emptyError, SourceUnreachable);
    }),
  );

  it.effect(
    "fails closed with SourceRequestDenied on the same port when a configured Convex hostname lookup fails or returns empty",
    () =>
      Effect.gen(function* () {
        const previousConvexUrl = process.env["CONVEX_URL"];
        const previousSiteUrl = process.env["CONVEX_SITE_URL"];

        try {
          process.env["CONVEX_URL"] = "http://unresolvable-convex.invalid:3210";
          delete process.env["CONVEX_SITE_URL"];

          for (const lookup of [throwingConvexLookup, emptyConvexLookup] as const) {
            const deniedLiteralIp = yield* openSource("jellyfin", {
              url: "http://10.0.0.5:3210",
              credentials: token(FIXTURE_API_KEY),
            }).pipe(Effect.provideService(SourceHostLookup, lookup), Effect.flip);

            assert.instanceOf(deniedLiteralIp, SourceRequestDenied);

            const deniedMappedIp = yield* validateSourceUrl(
              "plex",
              "http://[::ffff:10.0.0.5]:3210",
            ).pipe(Effect.provideService(SourceHostLookup, lookup), Effect.flip);

            assert.instanceOf(deniedMappedIp, SourceRequestDenied);

            const deniedAlias = yield* openSource("jellyfin", {
              url: "http://target-alias.internal:3210",
              credentials: token(FIXTURE_API_KEY),
            }).pipe(Effect.provideService(SourceHostLookup, lookup), Effect.flip);

            assert.instanceOf(deniedAlias, SourceRequestDenied);

            const allowedLiteralIp = yield* validateSourceUrl(
              "jellyfin",
              "http://10.0.0.5:8096",
            ).pipe(Effect.provideService(SourceHostLookup, lookup));

            assert.strictEqual(allowedLiteralIp.host, "10.0.0.5:8096");

            const allowedAlias = yield* validateSourceUrl(
              "plex",
              "http://target-alias.internal:32400",
            ).pipe(Effect.provideService(SourceHostLookup, lookup));

            assert.strictEqual(allowedAlias.host, "target-alias.internal:32400");
          }
        } finally {
          if (previousConvexUrl === undefined) delete process.env["CONVEX_URL"];
          else process.env["CONVEX_URL"] = previousConvexUrl;

          if (previousSiteUrl === undefined) delete process.env["CONVEX_SITE_URL"];
          else process.env["CONVEX_SITE_URL"] = previousSiteUrl;
        }
      }),
  );

  it.effect("rejects a metadata IP returned at connect-time DNS lookup (DNS rebinding)", () =>
    withServer(startJellyfinFixture, (server) =>
      Effect.gen(function* () {
        const port = new URL(server.url).port;
        let lookups = 0;

        const rebindingLookup = async () => {
          lookups += 1;

          return lookups === 1
            ? ([{ address: "127.0.0.1", family: 4 }] as const)
            : ([{ address: "169.254.169.254", family: 4 }] as const);
        };

        const denied = yield* openSource("jellyfin", {
          url: `http://rebind.test:${port}`,
          credentials: token(FIXTURE_API_KEY),
        }).pipe(Effect.provideService(SourceHostLookup, rebindingLookup), Effect.flip);

        assert.instanceOf(denied, SourceRequestDenied);
        assert.strictEqual(lookups, 2);
        assert.deepStrictEqual(server.requests, []);

        let rebindAfterOpen = false;

        const lateRebindingLookup = async () =>
          rebindAfterOpen
            ? ([{ address: "::ffff:169.254.169.254", family: 6 }] as const)
            : ([{ address: "127.0.0.1", family: 4 }] as const);

        const session = yield* openSource("jellyfin", {
          url: `http://late-rebind.test:${port}`,
          credentials: token(FIXTURE_API_KEY),
        }).pipe(Effect.provideService(SourceHostLookup, lateRebindingLookup));

        rebindAfterOpen = true;
        const lateDenied = yield* session.items.pipe(Effect.flip);

        assert.instanceOf(lateDenied, SourceRequestDenied);
      }),
    ),
  );

  it.effect(
    "closes HTTP agents and drains/cancels large 401 response bodies cleanly on scope exit",
    () =>
      Effect.gen(function* () {
        const sockets = new Set<Socket>();
        const closedWaiters: Array<() => void> = [];
        const largeBody = Buffer.alloc(2 * 1024 * 1024, "x");

        const server = createServer((_request, response) => {
          response.writeHead(401, {
            "content-type": "text/plain",
            "content-length": String(largeBody.length),
          });
          response.end(largeBody);
        });

        server.on("connection", (socket) => {
          sockets.add(socket);
          socket.once("close", () => {
            sockets.delete(socket);

            if (sockets.size === 0) {
              for (const resolve of closedWaiters.splice(0)) resolve();
            }
          });
        });

        const url = yield* Effect.promise(
          () =>
            new Promise<string>((resolve, reject) => {
              server.once("error", reject);
              server.listen(0, "127.0.0.1", () => {
                const address = server.address();

                if (address === null || Predicate.isString(address)) {
                  reject(new Error("expected TCP address"));

                  return;
                }

                const tcp: AddressInfo = address;

                resolve(`http://127.0.0.1:${String(tcp.port)}`);
              });
            }),
        );

        try {
          const error = yield* Effect.scoped(
            openSource("plex", {
              url,
              credentials: token("bad-token"),
            }),
          ).pipe(Effect.flip);

          assert.instanceOf(error, SourceAuthFailed);

          if (sockets.size > 0) {
            yield* Effect.promise(
              () =>
                new Promise<void>((resolve, reject) => {
                  const timer = setTimeout(() => {
                    reject(
                      new Error(
                        `Expected all sockets to close cleanly, ${String(sockets.size)} still open`,
                      ),
                    );
                  }, 2000);

                  closedWaiters.push(() => {
                    clearTimeout(timer);
                    resolve();
                  });
                }),
            );
          }

          assert.strictEqual(sockets.size, 0);
        } finally {
          for (const socket of sockets) socket.destroy();
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                server.close(() => resolve());
              }),
          );
        }
      }),
  );
});
