import { createServer } from "node:http";

import { serverFunctions, UpdateCheck } from "@lar-media/contracts/server-functions";
import type { UpdateCheckState } from "@lar-media/contracts/server-functions";
import { EpochMillis } from "@lar-media/contracts/units";
import { assert, describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Option, Schema, Stream, SubscriptionRef } from "effect";
import { TestClock } from "effect/testing";

import * as Outbound from "../http/outbound.ts";
import * as CoreSession from "./core-session.ts";
import * as CoreUpdates from "./core-updates.ts";

const MINUTE = 60 * 1000;

const HOUR = 60 * MINUTE;

const DAY = 24 * HOUR;

/** One request the stand-in GitHub received. */
interface GithubRequest {
  readonly path: string;
  readonly accept: string | undefined;
  readonly userAgent: string | undefined;
}

/** How the stand-in GitHub answers. */
interface Reply {
  readonly status: number;
  readonly body?: Schema.Json;
  readonly headers?: Readonly<Record<string, string>>;
}

const tagged = (tag: string): Reply => ({ status: 200, body: { tag_name: tag, draft: false } });

const decodeAddress = Schema.decodeUnknownSync(Schema.Struct({ port: Schema.Finite }));

/** A stand-in GitHub on a local port that records each request and answers with `reply()`. */
const fakeGithub = (first: Reply) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const requests: Array<GithubRequest> = [];
      let reply = first;

      const server = createServer((incoming, outgoing) => {
        requests.push({
          path: incoming.url ?? "/",
          accept: incoming.headers.accept,
          userAgent: incoming.headers["user-agent"],
        });
        outgoing.writeHead(reply.status, { "content-type": "application/json", ...reply.headers });
        outgoing.end(JSON.stringify(reply.body ?? { message: "stand-in" }));
      });

      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
      });

      const url = `http://127.0.0.1:${String(decodeAddress(server.address()).port)}`;

      return {
        server,
        github: {
          url,
          latest: `${url}/repos/lmdevv/lar/releases/latest`,
          requests: () => [...requests],
          answer: (next: Reply) => {
            reply = next;
          },
        },
      };
    }),
    ({ server }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => {
              resolve();
            });
          }),
      ),
  ).pipe(Effect.map(({ github }) => github));

/** A core holding the admins' switch and the server's row, which the server watches and writes. */
const fakeCore = (initial: UpdateCheckState) =>
  Effect.map(SubscriptionRef.make(initial), (state) => ({
    state,
    session: CoreSession.Service.of({
      status: Effect.succeed("signed-in"),
      run: () => Effect.die(new Error("not used")),
      call: (fn, ...params) =>
        fn.name === serverFunctions.recordUpdateCheck.name
          ? Schema.decodeUnknownEffect(UpdateCheck)(params[0]).pipe(
              Effect.flatMap((row) =>
                SubscriptionRef.update(state, (now) => ({ enabled: now.enabled, row })),
              ),
              Effect.andThen(Schema.decodeEffect(fn.result)(null)),
              Effect.orDie,
            )
          : Effect.die(new Error(`not used: ${fn.name}`)),
      watch: (fn, ..._params) =>
        fn.name === serverFunctions.updateCheckState.name
          ? SubscriptionRef.changes(state).pipe(
              Stream.mapEffect((now) => Schema.decodeEffect(fn.result)(now)),
              Stream.orDie,
            )
          : Stream.die(new Error(`not used: ${fn.name}`)),
    }),
  }));

const at = (millis: number): EpochMillis => EpochMillis.make(millis);

/** A row of a server on 0.11.1 in a Docker install, due at once. */
const row = (fields: Partial<UpdateCheck> = {}): UpdateCheck => ({
  release: fields.release ?? "0.11.1",
  install: fields.install ?? "docker",
  allowed: fields.allowed ?? true,
  available: fields.available ?? null,
  checkedAt: fields.checkedAt ?? null,
  nextAt: fields.nextAt ?? at(0),
});

/** Starts the check on 0.11.1 against a stand-in GitHub and a core holding `state`. */
const started = (
  state: UpdateCheckState,
  reply: Reply,
  options: Partial<CoreUpdates.Options> = {},
) =>
  Effect.gen(function* () {
    const github = yield* fakeGithub(reply);
    const core = yield* fakeCore(state);

    yield* Layer.build(
      CoreUpdates.layer({
        release: "0.11.1",
        install: "docker",
        allowed: true,
        url: github.latest,
        ...options,
      }).pipe(
        Layer.provide(Layer.succeed(CoreSession.Service, core.session)),
        Layer.provide(Outbound.layer),
      ),
    );

    /** The first row `predicate` holds for, now or once the server writes it. */
    const rowWhere = (predicate: (row: UpdateCheck) => boolean) =>
      SubscriptionRef.changes(core.state).pipe(
        Stream.map((now) => now.row),
        Stream.filter((now): now is UpdateCheck => now !== null && predicate(now)),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );

    return { github, core, rowWhere };
  });

/** Lets real time pass, for requests that would be on their way to arrive. */
const quiet = Effect.promise(
  () =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, 300);
    }),
);

const between = (value: number, least: number, most: number): void => {
  expect(value).toBeGreaterThanOrEqual(least);
  expect(value).toBeLessThanOrEqual(most);
};

describe("CoreUpdates.layer", { timeout: 20_000 }, () => {
  it.effect("asks GitHub once on its first start and records the newer release", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { github, rowWhere } = yield* started(
          { enabled: true, row: null },
          tagged("v0.12.0"),
        );

        const recorded = yield* rowWhere((now) => now.checkedAt !== null);

        assert.deepStrictEqual(
          recorded,
          row({ available: "0.12.0", checkedAt: at(0), nextAt: recorded.nextAt }),
        );
        between(recorded.nextAt, DAY, DAY + HOUR);

        yield* quiet;
        assert.deepStrictEqual(github.requests(), [
          {
            path: "/repos/lmdevv/lar/releases/latest",
            accept: "application/vnd.github+json",
            userAgent: "Lar",
          },
        ]);
      }),
    ),
  );

  it.effect("asks nothing on a restart within the day, and again once the day is over", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const before = row({
          available: "0.12.0",
          checkedAt: at(0),
          nextAt: at(DAY + 30 * MINUTE),
        });

        yield* TestClock.setTime(2 * HOUR);

        const { github, core, rowWhere } = yield* started(
          { enabled: true, row: before },
          tagged("v0.12.1"),
        );

        yield* quiet;
        assert.strictEqual(github.requests().length, 0);
        assert.deepStrictEqual((yield* SubscriptionRef.get(core.state)).row, before);

        yield* TestClock.setTime(DAY + 30 * MINUTE);

        const recorded = yield* rowWhere((now) => now.checkedAt === DAY + 30 * MINUTE);

        assert.strictEqual(recorded.available, "0.12.1");
        assert.strictEqual(github.requests().length, 1);
      }),
    ),
  );

  it.effect("asks nothing while the admins' switch is off, and at once when it turns on", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { github, core, rowWhere } = yield* started(
          { enabled: false, row: row() },
          tagged("v0.12.0"),
        );

        yield* quiet;
        assert.strictEqual(github.requests().length, 0);

        yield* SubscriptionRef.update(core.state, (now) => ({ enabled: true, row: now.row }));

        const recorded = yield* rowWhere((now) => now.checkedAt !== null);

        assert.strictEqual(recorded.available, "0.12.0");
        assert.strictEqual(github.requests().length, 1);

        yield* SubscriptionRef.update(core.state, (now) => ({ enabled: false, row: now.row }));
        yield* TestClock.adjust(2 * DAY);
        yield* quiet;
        assert.strictEqual(github.requests().length, 1);
      }),
    ),
  );

  it.effect("records that LAR_UPDATE_CHECK is off and never asks", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { github, rowWhere } = yield* started(
          { enabled: true, row: null },
          tagged("v0.12.0"),
          { allowed: false },
        );

        assert.deepStrictEqual(yield* rowWhere(() => true), row({ allowed: false }));

        yield* TestClock.adjust(2 * DAY);
        yield* quiet;
        assert.strictEqual(github.requests().length, 0);
      }),
    ),
  );

  it.effect("waits for a rate limit to reset, keeping what it learned before", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const before = row({ available: "0.11.5", checkedAt: at(0), nextAt: at(HOUR) });

        yield* TestClock.setTime(HOUR);

        const { github, rowWhere } = yield* started(
          { enabled: true, row: before },
          {
            status: 403,
            headers: {
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": String((3 * HOUR) / 1000),
            },
          },
        );

        const limited = yield* rowWhere((now) => now.nextAt !== HOUR);

        assert.deepStrictEqual(
          limited,
          row({ available: "0.11.5", checkedAt: at(0), nextAt: limited.nextAt }),
        );
        between(limited.nextAt, 3 * HOUR, 3 * HOUR + 5 * MINUTE);

        github.answer(tagged("v0.12.0"));
        // Exactly to the reset: a later time would also pass the ask's timeout before the
        // stand-in's real answer arrives.
        yield* TestClock.setTime(limited.nextAt);

        const recorded = yield* rowWhere((now) => now.checkedAt === limited.nextAt);

        assert.strictEqual(recorded.available, "0.12.0");
        assert.strictEqual(github.requests().length, 2);
      }),
    ),
  );

  it.effect("asks at once on another release and forgets the release it found before", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(HOUR);

        const { github, rowWhere } = yield* started(
          {
            enabled: true,
            row: row({
              release: "0.11.0",
              available: "0.11.1",
              checkedAt: at(0),
              nextAt: at(20 * HOUR),
            }),
          },
          tagged("v0.11.1"),
        );

        const upgraded = yield* rowWhere((now) => now.release === "0.11.1");

        assert.deepStrictEqual(upgraded, row({ checkedAt: at(0), nextAt: at(HOUR) }));

        const recorded = yield* rowWhere((now) => now.checkedAt === HOUR);

        assert.strictEqual(recorded.available, null);
        assert.strictEqual(github.requests().length, 1);
      }),
    ),
  );

  /** What each answer leaves of a row that had found 0.11.5 and never heard from GitHub. */
  const answers: ReadonlyArray<{
    readonly name: string;
    readonly reply: Reply;
    readonly available: string | null;
    readonly answered: boolean;
    readonly nextAt: readonly [number, number];
  }> = [
    {
      name: "a v tag",
      reply: tagged("v0.12.0"),
      available: "0.12.0",
      answered: true,
      nextAt: [DAY, DAY + HOUR],
    },
    {
      name: "a bare tag",
      reply: tagged("0.12.0"),
      available: "0.12.0",
      answered: true,
      nextAt: [DAY, DAY + HOUR],
    },
    {
      name: "its own release",
      reply: tagged("v0.11.1"),
      available: null,
      answered: true,
      nextAt: [DAY, DAY + HOUR],
    },
    {
      name: "no release (404)",
      reply: { status: 404 },
      available: null,
      answered: true,
      nextAt: [DAY, DAY + HOUR],
    },
    {
      name: "a tag that is no release",
      reply: tagged("latest"),
      available: "0.11.5",
      answered: false,
      nextAt: [6 * HOUR, 6 * HOUR],
    },
    {
      name: "no tag",
      reply: { status: 200, body: { name: "Lar" } },
      available: "0.11.5",
      answered: false,
      nextAt: [6 * HOUR, 6 * HOUR],
    },
    {
      name: "a server error",
      reply: { status: 502 },
      available: "0.11.5",
      answered: false,
      nextAt: [6 * HOUR, 6 * HOUR],
    },
    {
      name: "a refusal that names no reset",
      reply: { status: 403 },
      available: "0.11.5",
      answered: false,
      nextAt: [6 * HOUR, 6 * HOUR],
    },
    {
      name: "a Retry-After",
      reply: { status: 429, headers: { "retry-after": "60" } },
      available: "0.11.5",
      answered: false,
      nextAt: [MINUTE, 6 * MINUTE],
    },
  ];

  for (const answer of answers) {
    it.effect(`reads ${answer.name}`, () =>
      Effect.scoped(
        Effect.gen(function* () {
          const before = row({ available: "0.11.5" });

          const { github, rowWhere } = yield* started({ enabled: true, row: before }, answer.reply);

          const recorded = yield* rowWhere((now) => now.nextAt !== 0);

          assert.deepStrictEqual(
            { available: recorded.available, checkedAt: recorded.checkedAt },
            { available: answer.available, checkedAt: answer.answered ? at(0) : null },
          );
          between(recorded.nextAt, ...answer.nextAt);
          assert.strictEqual(github.requests().length, 1);
        }),
      ),
    );
  }

  it.effect("follows no redirect, as when the repository moved", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { github, rowWhere } = yield* started(
          { enabled: true, row: row() },
          { status: 301, headers: { location: "/repos/lmdevv/moved/releases/latest" } },
        );

        const recorded = yield* rowWhere((now) => now.nextAt !== 0);

        assert.strictEqual(recorded.nextAt, 6 * HOUR);
        yield* quiet;
        assert.deepStrictEqual(
          github.requests().map((request) => request.path),
          ["/repos/lmdevv/lar/releases/latest"],
        );
      }),
    ),
  );
});
