import { createServer, request } from "node:http";

import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { assert, layer } from "@effect/vitest";
import {
  ConnectOutcome,
  DeviceEventsRequest,
  LogRecord,
  MAX_DEVICE_EVENTS,
  MAX_DEVICE_EVENTS_BYTES,
  MAX_DEVICE_SPAN_MS,
  MAX_DRIFT_MS,
} from "@lar-media/contracts/diagnostics";
import { Unauthenticated } from "@lar-media/contracts/errors";
import { PlaybackSessionId, UserId } from "@lar-media/contracts/ids";
import {
  Clock,
  Context,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Logger,
  Option,
  Predicate,
  Redacted,
  Schema,
} from "effect";
import { FetchHttpClient, HttpServer } from "effect/http";
import { TestClock } from "effect/testing";

import * as CoreCallers from "../core/core-callers.ts";
import { MAX_REQUEST_BODY_BYTES } from "../http/hardening.ts";
import { serve } from "../http/http-server.ts";
import * as LogsRoutes from "../logging/logs-routes.ts";
import * as RetainedLogs from "../logging/retained-logs.ts";
import { redactedLine } from "../observability.ts";
import * as DeviceEvents from "./device-events.ts";

/** Sessions the core ended: it accepts no token of theirs. */
const ended = new Set<string>();

let issued = 0;

const encoded = (value: Schema.Json): string =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

/**
 * A new token of `person`'s session `session`, their only one unless named, shaped as the core's: a
 * JWT whose subject names the person and the session. Each call issues another, as a page's
 * refresh does. A `forged` one is not signed by the core's key, so the core refuses it.
 */
const tokenOf = (person: string, session = `session_${person}`, forged = false): string => {
  issued += 1;

  return [
    encoded({ alg: "RS256", typ: "JWT" }),
    encoded({ sub: `${person}|${session}`, iat: issued }),
    forged ? "forged" : "signed",
  ].join(".");
};

const ADMIN_TOKEN = tokenOf("admin");

const decodeSubject = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ sub: Schema.String })),
);

/** The person and session of a token the core signed and whose session it has not ended. */
const liveClaim = (token: string): Option.Option<readonly [string, string]> => {
  const [, payload = "", signature] = token.split(".");

  if (signature !== "signed") return Option.none();

  return decodeSubject(Buffer.from(payload, "base64url").toString("utf8")).pipe(
    Option.flatMap(({ sub }) => {
      const [person = "", session = ""] = sub.split("|");

      return ended.has(session) ? Option.none() : Option.some([person, session] as const);
    }),
  );
};

/**
 * The admin; a member on device `dev<id>` for every `member-<id>`, so each test has its own
 * budget; a member signed in on no device, as an API key is, for every `key-<id>`; and a share-link
 * guest, on no device either, for every `guest-<id>`.
 */
const callerOfPerson = (person: string): Option.Option<CoreCallers.Caller> => {
  if (person === "admin") {
    return Option.some({
      userId: UserId.make("user_admin"),
      role: "admin",
      scopes: ["account", "admin"],
      deviceId: null,
    });
  }

  const [kind, id] = person.split("-");

  if (id === undefined) return Option.none();

  if (kind === "guest") {
    return Option.some({
      userId: UserId.make(`user_${id}`),
      role: "guest",
      scopes: ["movies:play", "music:play"],
      deviceId: null,
    });
  }

  return kind === "member" || kind === "key"
    ? Option.some({
        userId: UserId.make(`user_${id}`),
        role: "member",
        scopes: ["account"],
        deviceId: kind === "member" ? `dev${id}` : null,
      })
    : Option.none();
};

/** Who the core says a token is: none for a token it did not sign or whose session ended. */
const callerOf = (token: string): Option.Option<CoreCallers.Caller> =>
  liveClaim(token).pipe(Option.flatMap(([person]) => callerOfPerson(person)));

const authLayer = Layer.succeed(
  CoreCallers.Service,
  CoreCallers.Service.of({
    authorize: (bearer) =>
      Effect.fromOption(callerOf(Redacted.value(bearer))).pipe(
        Effect.mapError(() => new Unauthenticated({ message: "Unknown token" })),
      ),
  }),
);

class Server extends Context.Service<Server, { readonly baseUrl: string }>()(
  "test/DeviceEventsServer",
) {}

const serverLayer = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "media-device-events-" });

    const logs = yield* RetainedLogs.make({
      directory,
      retention: { maxAgeMs: Duration.toMillis(Duration.days(14)), maxBytes: 1 << 29 },
    });

    const retainedLogger = Logger.make((options) => {
      logs.append(redactedLine.log(options), options.date.getTime());
    });

    const routes = serve(Layer.mergeAll(LogsRoutes.layer, DeviceEvents.layer)).pipe(
      Layer.provide(Layer.mergeAll(authLayer, Layer.succeed(RetainedLogs.Service, logs))),
      Layer.provide(Logger.layer([retainedLogger])),
      Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0, host: "127.0.0.1" })),
    );

    const ready = Layer.effect(
      Server,
      HttpServer.addressFormattedWith((baseUrl) => Effect.succeed(Server.of({ baseUrl }))),
    );

    return ready.pipe(Layer.provideMerge(routes));
  }),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)));

const PATH = "/api/device-events";

const post = (path: string, token: Option.Option<string>, body: Schema.Json) =>
  Effect.gen(function* () {
    const { baseUrl } = yield* Server;
    const headers = new Headers({ "content-type": "application/json" });

    if (Option.isSome(token)) headers.set("authorization", `Bearer ${token.value}`);

    return yield* Effect.promise(() =>
      fetch(`${baseUrl}${path}`, { method: "POST", headers, body: JSON.stringify(body) }),
    );
  });

const postRaw = (body: string, token: string) =>
  Effect.gen(function* () {
    const { baseUrl } = yield* Server;

    return yield* Effect.promise(() =>
      fetch(`${baseUrl}${PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body,
      }),
    );
  });

/** The status the route answers a body sent in chunks, with no declared length. */
const postChunked = (body: string, token: string) =>
  Effect.gen(function* () {
    const { baseUrl } = yield* Server;

    return yield* Effect.callback<number>((resume) => {
      const outgoing = request(`${baseUrl}${PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      });

      outgoing.on("response", (response) => {
        response.resume();
        resume(Effect.succeed(response.statusCode ?? 0));
      });
      outgoing.on("error", () => {
        resume(Effect.succeed(0));
      });

      for (let at = 0; at < body.length; at += 4096) outgoing.write(body.slice(at, at + 4096));
      outgoing.end();
    });
  });

const unique = () => crypto.randomUUID().slice(0, 8);

/**
 * Posts with tokens the core does not know until the route refuses one with 429, as a flood of
 * made-up tokens does; answers that status.
 */
const floodUnknownTokens = Effect.gen(function* () {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const response = yield* post(PATH, Option.some(`made-up-${unique()}`), batch([applied(1)]));

    if (response.status !== 401) return response.status;
  }

  return 401;
});

/** Lets the budget unknown tokens share fill again, for the tests after. */
const refillUnknown = TestClock.adjust(Duration.minutes(1));

const decodeRecord = Schema.decodeUnknownSync(Schema.fromJsonString(LogRecord));

const grep = (text: string) =>
  Effect.gen(function* () {
    const response = yield* post("/api/logs", Option.some(ADMIN_TOKEN), { grep: text });
    const body = yield* Effect.promise(() => response.text());

    return body
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => decodeRecord(line));
  });

const batch = (events: ReadonlyArray<Schema.Json>, fields: Record<string, Schema.Json> = {}) => ({
  platform: "web",
  app: "music",
  events,
  ...fields,
});

const PLAYBACK = "0f1e2d3c-4b5a-4968-8776-655443322110";

const START = "9a8b7c6d-5e4f-4321-8765-0fedcba98765";

const applied = (revision: number) => ({
  ageMs: 0,
  event: {
    _tag: "ConnectRequest",
    revision,
    ask: "transport",
    outcome: "applied",
    lagMs: 340,
    heldMs: 12,
  },
});

/** The largest batch the schema accepts: every event the longest one, every field at its bound. */
const largestBatch = (): DeviceEventsRequest => ({
  platform: "web",
  app: "music",
  events: Array.from({ length: MAX_DEVICE_EVENTS }, () => ({
    ageMs: 600_000,
    playbackId: PlaybackSessionId.make("a".repeat(64)),
    startId: PlaybackSessionId.make("b".repeat(64)),
    event: {
      _tag: "JamCorrections",
      jamId: "c".repeat(64),
      windowMs: MAX_DEVICE_SPAN_MS,
      seeks: Number.MAX_SAFE_INTEGER,
      nudges: Number.MAX_SAFE_INTEGER,
      samples: Number.MAX_SAFE_INTEGER,
      medianDriftMs: -MAX_DRIFT_MS,
      worstDriftMs: -MAX_DRIFT_MS,
      ignoredEvents: Number.MAX_SAFE_INTEGER,
      droppedClockSamples: Number.MAX_SAFE_INTEGER,
      refusedMoves: Number.MAX_SAFE_INTEGER,
    },
  })),
});

layer(serverLayer, { timeout: 30_000 })("device events", (it) => {
  it.effect("write a device's decisions as its session's person and device", () =>
    Effect.gen(function* () {
      const id = unique();
      const now = yield* Clock.currentTimeMillis;

      const response = yield* post(
        PATH,
        Option.some(tokenOf(`member-${id}`)),
        batch([
          { ...applied(7), playbackId: PLAYBACK, startId: START },
          {
            ageMs: 3000,
            event: {
              _tag: "ConnectRequest",
              revision: 8,
              ask: "load",
              outcome: "queue-write-failed",
              lagMs: null,
              heldMs: 2100,
            },
          },
          { ageMs: 0, event: { _tag: "ConnectSuperseded", requests: 2, revision: 9 } },
          { ageMs: 0, event: { _tag: "JamFollow", jamId: "k57jam", state: "blocked" } },
          {
            ageMs: 0,
            event: {
              _tag: "JamCorrections",
              jamId: "k57jam",
              windowMs: 30_000,
              seeks: 1,
              nudges: 2,
              samples: 58,
              medianDriftMs: 40,
              worstDriftMs: -310,
              ignoredEvents: 1,
              droppedClockSamples: 0,
              refusedMoves: 0,
            },
          },
          { ageMs: 0, event: { _tag: "MoveUnanswered", targetDeviceId: "k57other" } },
          { ageMs: 0, event: { _tag: "LockScreenIgnored", press: "pause" } },
          { ageMs: 0, event: { _tag: "EventsDropped", count: 4 } },
        ]),
      );

      assert.strictEqual(response.status, 204);

      const records = yield* grep(`user_${id}`);
      const byMessage = new Map(records.map((record) => [record.message, record]));

      assert.deepStrictEqual(
        records.map((record) => [record.message, record.level]),
        [
          ["Connect.request", "INFO"],
          ["Connect.request", "WARN"],
          ["Connect.superseded", "INFO"],
          ["Jam.follow", "WARN"],
          ["Jam.corrections", "INFO"],
          ["Connect.move_unanswered", "WARN"],
          ["LockScreen.press_ignored", "INFO"],
          ["Device.events_dropped", "WARN"],
        ],
      );

      assert.deepInclude(records[0]?.annotations, {
        source: "device",
        userId: `user_${id}`,
        deviceId: `dev${id}`,
        platform: "web",
        app: "music",
        playbackId: PLAYBACK,
        startId: START,
        revision: 7,
        ask: "transport",
        outcome: "applied",
        lagMs: 340,
        heldMs: 12,
      });

      assert.deepInclude(records[1]?.annotations, { lagMs: null, outcome: "queue-write-failed" });
      assert.notProperty(records[1]?.annotations, "playbackId");

      const occurredAt = records[1]?.annotations["occurredAt"];
      const failedAt = Date.parse(Predicate.isString(occurredAt) ? occurredAt : "");

      assert.isAtMost(Math.abs(failedAt - (now - 3000)), 1000);

      assert.deepInclude(byMessage.get("Jam.corrections")?.annotations, {
        jamId: "k57jam",
        seeks: 1,
        nudges: 2,
        medianDriftMs: 40,
        worstDriftMs: -310,
      });
      assert.deepInclude(byMessage.get("Device.events_dropped")?.annotations, { dropped: 4 });
    }),
  );

  it.effect(
    "refuse a session on no device, and a batch that names a device or person, writing nothing",
    () =>
      Effect.gen(function* () {
        const id = unique();
        const member = Option.some(tokenOf(`member-${id}`));

        const guest = yield* post(PATH, Option.some(tokenOf(`guest-${id}`)), batch([applied(1)]));
        const key = yield* post(PATH, Option.some(tokenOf(`key-${id}`)), batch([applied(1)]));
        const named = yield* post(PATH, member, batch([applied(2)], { deviceId: "k57forged" }));

        const person = yield* post(
          PATH,
          member,
          batch([{ ...applied(3), userId: "user_someone_else" }]),
        );

        assert.deepStrictEqual(
          [guest.status, key.status, named.status, person.status],
          [403, 403, 400, 400],
        );
        assert.deepInclude(yield* Effect.promise(() => guest.json()), { code: "forbidden" });
        assert.deepStrictEqual(yield* grep(`user_${id}`), []);
      }),
  );

  it.effect("refuse any text outside the fixed set, and a start without its playback", () =>
    Effect.gen(function* () {
      const id = unique();
      const token = Option.some(tokenOf(`member-${id}`));

      const outcome = yield* post(
        PATH,
        token,
        batch([{ ageMs: 0, event: { ...applied(1).event, outcome: "my phone did nothing" } }]),
      );

      const jam = yield* post(
        PATH,
        token,
        batch([{ ageMs: 0, event: { _tag: "JamFollow", jamId: "mt_link.secret", state: "left" } }]),
      );

      const playback = yield* post(
        PATH,
        token,
        batch([{ ...applied(1), playbackId: "https://lar.example/guest#mg_x" }]),
      );

      const orphan = yield* post(PATH, token, batch([{ ...applied(1), startId: START }]));

      assert.deepStrictEqual(
        [outcome.status, jam.status, playback.status, orphan.status],
        [400, 400, 400, 400],
      );
      assert.deepStrictEqual(yield* grep(`user_${id}`), []);
      assert.isTrue(ConnectOutcome.literals.every((literal) => /^[a-z-]+$/u.test(literal)));
    }),
  );

  it.effect("refuse a body past the cap, or of no declared length, before reading it", () =>
    Effect.gen(function* () {
      const token = tokenOf(`member-${unique()}`);
      const oversize = `{"pad":"${"a".repeat(MAX_DEVICE_EVENTS_BYTES)}"}`;

      const declared = yield* postRaw(oversize, token);
      const streamed = yield* postChunked(oversize, token);

      const largest = JSON.stringify(
        yield* Schema.encodeEffect(Schema.toCodecJson(DeviceEventsRequest))(largestBatch()),
      );

      const accepted = yield* postRaw(largest, token);

      assert.strictEqual(declared.status, 413);
      assert.strictEqual(streamed, 411);
      assert.strictEqual(accepted.status, 204);
      assert.isAtMost(new TextEncoder().encode(largest).length, MAX_DEVICE_EVENTS_BYTES);
      assert.isAtMost(MAX_DEVICE_EVENTS_BYTES, MAX_REQUEST_BODY_BYTES);
    }),
  );

  it.effect("refuse a caller that is not signed in", () =>
    Effect.gen(function* () {
      const anonymous = yield* post(PATH, Option.none(), batch([applied(1)]));
      const unknown = yield* post(PATH, Option.some("revoked-token"), batch([applied(1)]));

      assert.strictEqual(anonymous.status, 401);
      assert.strictEqual(unknown.status, 401);
    }),
  );

  it.effect(
    "answer a post with no token at once, so no burst of them refuses a member's batch",
    () =>
      Effect.gen(function* () {
        const statuses = new Set<number>();

        for (let attempt = 0; attempt < 135; attempt += 1) {
          statuses.add((yield* post(PATH, Option.none(), batch([applied(1)]))).status);
        }

        const member = yield* post(
          PATH,
          Option.some(tokenOf(`member-${unique()}`)),
          batch([applied(1)]),
        );

        assert.deepStrictEqual([...statuses], [401]);
        assert.strictEqual(member.status, 204);
      }),
  );

  it.effect(
    "keep a member's session apart from a flood of tokens the core does not know, through each token the session swaps in",
    () =>
      Effect.gen(function* () {
        const id = unique();
        const member = `member-${id}`;
        const first = yield* post(PATH, Option.some(tokenOf(member)), batch([applied(1)]));
        const flood = yield* floodUnknownTokens;
        // The page swaps in a new token of the same session, as it does every few minutes.
        const swapped = yield* post(PATH, Option.some(tokenOf(member)), batch([applied(2)]));

        const stranger = yield* post(
          PATH,
          Option.some(tokenOf(`member-${unique()}`)),
          batch([applied(1)]),
        );

        yield* refillUnknown;
        const written = yield* grep(`user_${id}`);

        assert.deepStrictEqual([first.status, flood, swapped.status], [204, 429, 204]);
        // A session the route never saw accepted shares the budget the flood used up.
        assert.strictEqual(stranger.status, 429);
        assert.deepStrictEqual(
          written.map((record) => record.annotations["revision"]),
          [1, 2],
        );
      }),
  );

  it.effect(
    "refuse a forged token that names a member's session, write nothing of it, and forget that session",
    () =>
      Effect.gen(function* () {
        const id = unique();
        const member = `member-${id}`;
        const first = yield* post(PATH, Option.some(tokenOf(member)), batch([applied(1)]));

        yield* floodUnknownTokens;

        const forged = yield* post(
          PATH,
          Option.some(tokenOf(member, undefined, true)),
          batch([applied(66)]),
        );

        // The core refused a token naming the session, so its next token shares the flooded budget.
        const next = yield* post(PATH, Option.some(tokenOf(member)), batch([applied(2)]));

        yield* refillUnknown;
        const accepted = yield* post(PATH, Option.some(tokenOf(member)), batch([applied(3)]));
        const written = yield* grep(`user_${id}`);

        assert.deepStrictEqual(
          [first, forged, next, accepted].map((response) => response.status),
          [204, 401, 429, 204],
        );
        assert.deepStrictEqual(
          written.map((record) => record.annotations["revision"]),
          [1, 3],
        );
      }),
  );

  it.effect("forget a session the core ended, and keep every other session's own budget", () =>
    Effect.gen(function* () {
      const leaving = `member-${unique()}`;
      const staying = `member-${unique()}`;
      const before = yield* post(PATH, Option.some(tokenOf(leaving)), batch([applied(1)]));
      const stayingBefore = yield* post(PATH, Option.some(tokenOf(staying)), batch([applied(1)]));

      ended.add(`session_${leaving}`);
      const refused = yield* post(PATH, Option.some(tokenOf(leaving)), batch([applied(2)]));

      yield* floodUnknownTokens;
      const afterRefusal = yield* post(PATH, Option.some(tokenOf(leaving)), batch([applied(3)]));
      const stillKnown = yield* post(PATH, Option.some(tokenOf(staying)), batch([applied(2)]));

      yield* refillUnknown;

      assert.deepStrictEqual(
        [before, stayingBefore, refused, afterRefusal, stillKnown].map(
          (response) => response.status,
        ),
        [204, 204, 401, 429, 204],
      );
    }),
  );

  it.effect("count each account's events, so a device stuck in a loop cannot flood the log", () =>
    Effect.gen(function* () {
      const id = unique();
      const fifty = Array.from({ length: 50 }, (_, index) => applied(index + 1));
      const statuses: Array<number> = [];

      for (let attempt = 0; attempt < 10; attempt += 1) {
        const response = yield* post(PATH, Option.some(tokenOf(`member-${id}`)), batch(fifty));

        statuses.push(response.status);

        if (response.status === 429) {
          assert.isNotNull(response.headers.get("retry-after"));
          break;
        }
      }

      const written = yield* grep(`user_${id}`);

      assert.deepStrictEqual(statuses, [204, 204, 204, 429]);
      assert.strictEqual(written.length, 150);

      yield* TestClock.adjust(Duration.seconds(30));

      const summaries = yield* grep("DeviceEvents.suppressed");
      const mine = summaries.find((record) => record.annotations["userId"] === `user_${id}`);

      assert.strictEqual(mine?.annotations["events"], 50);
    }),
  );
});
