import { isDeepStrictEqual } from "node:util";

import { Deferred, Effect, Option, Schema } from "effect";
import type { Scope } from "effect";
import { describe, expect, it, vi } from "vitest";

import type { QueryState } from "../query-watch";
import * as FakeConvex from "../testing/fake-convex";
import { jwtIssuedAt, Reply } from "../testing/fake-convex";
import type { KeyValueStore } from "../token-storage";
import { createPlatform } from "./promise";
import type { PlatformSdk } from "./promise";
import type { SaveAnswers } from "./saved-answers";

const ADA = "user-1|session-1";

const GRACE = "user-2|session-2";

const tokenOf = (subject: string): string => jwtIssuedAt(Date.now(), 3600, subject);

/** The refresh token of `subject`'s session: renewing with it keeps that session. */
const refreshTokenOf = (subject: string): string => `refresh-${subject}`;

const decodeRenewal = Schema.decodeUnknownOption(Schema.Struct({ refreshToken: Schema.String }));

/** Who a sign-in signs in: a renewal keeps its refresh token's session; any other is Grace's. */
const signedInBy = (args: Schema.Json): string =>
  decodeRenewal(args).pipe(
    Option.flatMap(({ refreshToken }) =>
      Option.fromNullishOr(
        [ADA, GRACE].find((subject) => refreshTokenOf(subject) === refreshToken),
      ),
    ),
    Option.getOrElse(() => GRACE),
  );

const SERVER_THEN = { name: "Lar", version: "0.9.0", hasOwner: true };

const SERVER_NOW = { name: "Lar at home", version: "0.10.0", hasOwner: true };

const meOf = (userId: string, sessionId: string, username: string) => ({
  userId,
  username,
  displayName: null,
  role: "owner",
  sessionId,
  kind: "password",
  scopes: ["account"],
  device: null,
  internet: false,
});

const ADA_ME = meOf("user-1", "session-1", "ada");

const RELEASE = "1.4.0";

const INFO = "core.server.info";

const ME = "core.auth.sessions.current";

const memoryFile = (text: string | null, readGate: Promise<void> = Promise.resolve()) => {
  const state = { text, writes: 0, removes: 0 };

  return {
    state,
    file: {
      read: async () => {
        await readGate;

        return state.text;
      },
      write: async (next: string) => {
        state.text = next;
        state.writes += 1;
      },
      remove: async () => {
        state.text = null;
        state.removes += 1;
      },
    },
  };
};

const storeHolding = (subject: string | null): KeyValueStore => {
  const items = new Map<string, string>();

  if (subject !== null) {
    items.set(
      "lar.session",
      JSON.stringify({ token: tokenOf(subject), refreshToken: refreshTokenOf(subject) }),
    );
  }

  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => {
      items.set(key, value);
    },
    removeItem: (key) => {
      items.delete(key);
    },
  };
};

const until = (check: () => boolean): Promise<void> =>
  vi.waitFor(() => expect(check()).toBe(true), { timeout: 5000, interval: 10 });

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const isLive = <A>(state: QueryState<A>): boolean => state.status === "success" && !state.saved;

const isSavedShown = <A>(state: QueryState<A>): boolean =>
  state.status === "success" && state.saved === true;

/**
 * The states `seen` shows, without loading and each change once: the connection may deliver the
 * same answer again, as Convex does when it runs a query again under a renewed token.
 */
const shownChanges = <A>(seen: ReadonlyArray<QueryState<A>>): ReadonlyArray<QueryState<A>> =>
  seen
    .filter((state) => state.status !== "loading")
    .filter((state, index, shown) => index === 0 || !isDeepStrictEqual(state, shown[index - 1]));

const decodeClaims = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ sub: Schema.String })),
);

const subjectOf = (request: { readonly authorization: string | undefined }): string | undefined => {
  const payload = request.authorization?.split(".")[1];

  return payload === undefined
    ? undefined
    : decodeClaims(Buffer.from(payload, "base64url").toString()).pipe(
        Option.map((claims) => claims.sub),
        Option.getOrUndefined,
      );
};

const parseWritten = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      release: Schema.String,
      server: Schema.String,
      session: Schema.String,
      answers: Schema.Array(
        Schema.Struct({ query: Schema.String, args: Schema.String, value: Schema.Unknown }),
      ),
    }),
  ),
);

const queriesIn = (file: { readonly answers: ReadonlyArray<{ readonly query: string }> }) =>
  file.answers.map((answer) => answer.query);

const heldRead = () => {
  const held = { finish: (): void => undefined };

  const done = new Promise<void>((resolve) => {
    held.finish = resolve;
  });

  return { done, finish: () => held.finish() };
};

const gate = () => Deferred.makeUnsafe<void>();

const letThrough = (deferred: Deferred.Deferred<void>) =>
  Effect.runPromise(Deferred.succeed(deferred, undefined));

const follow = <A>(watch: {
  subscribe: (f: () => void) => () => void;
  getSnapshot: () => QueryState<A>;
}) => {
  const seen: Array<QueryState<A>> = [watch.getSnapshot()];
  const stop = watch.subscribe(() => seen.push(watch.getSnapshot()));

  return { seen, stop, now: () => watch.getSnapshot() };
};

interface Launch {
  readonly subject: string | null;
  readonly file: ReturnType<typeof memoryFile>["file"];
  readonly queries?: ReadonlyArray<string>;
  readonly release?: string;
  readonly maxLength?: number;
  readonly choose?: SaveAnswers["choose"];
}

const open = (fake: FakeConvex.FakeConvex, launch: Launch): PlatformSdk => {
  const saved: SaveAnswers = {
    file: launch.file,
    release: launch.release ?? RELEASE,
    queries: launch.queries ?? [INFO, ME],
    maxAge: "7 days",
    maxLength: launch.maxLength ?? 100_000,
    choose: launch.choose,
  };

  return createPlatform({
    url: fake.url,
    signInUrl: fake.signInUrl,
    connection: "websocket",
    storage: storeHolding(launch.subject),
    saved,
  });
};

const withFake = <A>(body: (fake: FakeConvex.FakeConvex) => Effect.Effect<A, never, Scope.Scope>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* FakeConvex.make;

        yield* fake.handle("auth:signIn", (request) => {
          const subject = signedInBy(request.args);

          return Effect.succeed(
            Reply.Success({
              value: { tokens: { token: tokenOf(subject), refreshToken: refreshTokenOf(subject) } },
            }),
          );
        });

        return yield* body(fake);
      }),
    ),
  );

/** The text a launch signed in as Ada saves once the server answered both saved queries. */
const savedByLastLaunch = (fake: FakeConvex.FakeConvex) =>
  Effect.gen(function* () {
    const disk = memoryFile(null);

    yield* fake.reply("core/server:info", Reply.Success({ value: SERVER_THEN }));
    yield* fake.reply("core/auth/sessions:current", Reply.Success({ value: ADA_ME }));

    const platform = open(fake, { subject: ADA, file: disk.file });

    return yield* Effect.promise(async () => {
      const info = follow(platform.core.server.info.watch());
      const me = follow(platform.core.auth.sessions.current.watch());

      await until(
        () => disk.state.text !== null && queriesIn(parseWritten(disk.state.text)).length === 2,
      );
      info.stop();
      me.stop();
      await platform.dispose();

      if (disk.state.text === null) throw new Error("Nothing was saved");

      return disk.state.text;
    });
  });

interface SavedEntry {
  readonly query: string;
  readonly value: unknown;
  readonly savedAt?: number;
}

const fileText = (fields: {
  readonly release?: string;
  readonly server: string;
  readonly session?: string;
  readonly answers?: ReadonlyArray<SavedEntry>;
}) =>
  JSON.stringify({
    release: fields.release ?? RELEASE,
    server: fields.server,
    session: fields.session ?? ADA,
    answers: (fields.answers ?? [{ query: INFO, value: SERVER_THEN }]).map((answer) => ({
      query: answer.query,
      args: "{}",
      savedAt: answer.savedAt ?? Date.now() - 60_000,
      value: answer.value,
    })),
  });

/** A file Ada's last launch left, holding the server's info and who she is. */
const adaFile = (fake: FakeConvex.FakeConvex) =>
  fileText({
    server: fake.url,
    answers: [
      { query: INFO, value: SERVER_THEN },
      { query: ME, value: ADA_ME },
    ],
  });

describe("saved answers", () => {
  it("saves the server's answers with their release, server, and session, and the next launch shows them until the server answers", async () => {
    const answer = gate();

    const { text, url, seen } = await withFake((fake) =>
      Effect.gen(function* () {
        const lastLaunch = yield* savedByLastLaunch(fake);
        const disk = memoryFile(lastLaunch);

        yield* fake.handle("core/server:info", () =>
          Effect.as(Deferred.await(answer), Reply.Success({ value: SERVER_NOW })),
        );

        const platform = open(fake, { subject: ADA, file: disk.file });

        const shown = yield* Effect.promise(async () => {
          const info = follow(platform.core.server.info.watch());

          await until(() => info.now().status === "success");
          await letThrough(answer);
          await until(() => isLive(info.now()));
          info.stop();
          await platform.dispose();

          return shownChanges(info.seen);
        });

        return { text: lastLaunch, url: fake.url, seen: shown };
      }),
    );

    const file = parseWritten(text);

    expect({
      ...file,
      answers: new Map(file.answers.map((saved) => [saved.query, saved])),
    }).toStrictEqual({
      release: RELEASE,
      server: url,
      session: ADA,
      answers: new Map([
        [INFO, { query: INFO, args: "{}", value: SERVER_THEN }],
        [ME, { query: ME, args: "{}", value: ADA_ME }],
      ]),
    });
    expect(seen).toStrictEqual([
      { status: "success", data: SERVER_THEN, saved: true },
      { status: "success", data: SERVER_NOW },
    ]);
  }, 20_000);

  it("never shows another session's saved answers, and deletes them", async () => {
    const { seen, left } = await withFake((fake) =>
      Effect.gen(function* () {
        const disk = memoryFile(adaFile(fake));

        yield* fake.handle("core/server:info", () => Effect.never);

        const platform = open(fake, { subject: GRACE, file: disk.file });

        return yield* Effect.promise(async () => {
          const info = follow(platform.core.server.info.watch());

          await until(() => disk.state.removes > 0);
          await pause(200);
          info.stop();
          await platform.dispose();

          return { seen: info.seen.map((state) => state.status), left: disk.state.text };
        });
      }),
    );

    expect({ seen, left }).toStrictEqual({ seen: ["loading"], left: null });
  }, 20_000);

  it("deletes saved answers at a launch signed out, finishing a sign-out the app didn't live through", async () => {
    const result = await withFake((fake) =>
      Effect.gen(function* () {
        const disk = memoryFile(adaFile(fake));

        yield* fake.handle("core/server:info", () => Effect.never);

        const platform = open(fake, { subject: null, file: disk.file });

        return yield* Effect.promise(async () => {
          const info = follow(platform.core.server.info.watch());

          await until(() => disk.state.removes > 0);
          info.stop();
          await platform.dispose();

          return { left: disk.state.text, seen: info.seen.map((state) => state.status) };
        });
      }),
    );

    expect(result).toStrictEqual({ left: null, seen: ["loading"] });
  }, 20_000);

  it("takes a saved answer back when another person signs in before the server answers, and saves nothing for them", async () => {
    const adaAnswer = gate();

    const { seen, left } = await withFake((fake) =>
      Effect.gen(function* () {
        const disk = memoryFile(adaFile(fake));

        yield* fake.reply("core/server:info", Reply.Success({ value: SERVER_NOW }));
        yield* fake.handle("core/auth/sessions:current", (request) =>
          subjectOf(request) === GRACE
            ? Effect.succeed(Reply.Success({ value: meOf("user-2", "session-2", "grace") }))
            : Effect.as(Deferred.await(adaAnswer), Reply.Success({ value: ADA_ME })),
        );

        const platform = open(fake, { subject: ADA, file: disk.file });

        return yield* Effect.promise(async () => {
          const me = follow(platform.core.auth.sessions.current.watch());

          await until(() => me.now().status === "success");

          const signingIn = platform.session.signInWithPassword({
            username: "grace",
            password: "secret",
          });

          await until(() => me.now().status === "loading");
          await letThrough(adaAnswer);
          await signingIn;
          await until(() => isLive(me.now()));
          await until(() => disk.state.removes > 0);
          await pause(1500);
          me.stop();
          await platform.dispose();

          return { seen: me.seen, left: disk.state };
        });
      }),
    );

    const savedShown = seen.flatMap((state, index) => (isSavedShown(state) ? [index] : []));

    expect(savedShown).toHaveLength(1);
    expect(seen.slice(savedShown[0], (savedShown[0] ?? 0) + 2)).toStrictEqual([
      { status: "success", data: ADA_ME, saved: true },
      { status: "loading" },
    ]);
    expect(left).toMatchObject({ text: null, writes: 0 });
  }, 20_000);

  it("drops a saved answer read after the server answered", async () => {
    const read = heldRead();

    const seen = await withFake((fake) =>
      Effect.gen(function* () {
        const disk = memoryFile(adaFile(fake), read.done);

        yield* fake.reply("core/server:info", Reply.Success({ value: SERVER_NOW }));

        const platform = open(fake, { subject: ADA, file: disk.file });

        return yield* Effect.promise(async () => {
          const info = follow(platform.core.server.info.watch());

          await until(() => info.now().status === "success");
          read.finish();
          await pause(300);
          info.stop();
          await platform.dispose();

          return shownChanges(info.seen);
        });
      }),
    );

    expect(seen).toStrictEqual([{ status: "success", data: SERVER_NOW }]);
  }, 20_000);

  it("saves an answer the server gave before the file was read", async () => {
    const read = heldRead();

    const written = await withFake((fake) =>
      Effect.gen(function* () {
        const disk = memoryFile(null, read.done);
        const calls = { count: 0 };

        // The one answer comes while the file is still being read; any later ask never answers.
        yield* fake.handle("core/server:info", () =>
          Effect.suspend(() => {
            calls.count += 1;

            return calls.count === 1
              ? Effect.succeed(Reply.Success({ value: SERVER_NOW }))
              : Effect.never;
          }),
        );

        const platform = open(fake, { subject: ADA, file: disk.file });

        return yield* Effect.promise(async () => {
          const info = follow(platform.core.server.info.watch());

          await until(() => isLive(info.now()));
          read.finish();
          await until(() => disk.state.writes > 0);
          info.stop();
          await platform.dispose();

          return parseWritten(disk.state.text);
        });
      }),
    );

    expect({ session: written.session, queries: queriesIn(written) }).toStrictEqual({
      session: ADA,
      queries: [INFO],
    });
  }, 20_000);

  it("saves only the queries it names, shows no saved answer for another, and drops one from the file", async () => {
    const result = await withFake((fake) =>
      Effect.gen(function* () {
        const firstDisk = memoryFile(null);

        yield* fake.reply("core/server:info", Reply.Success({ value: SERVER_THEN }));
        yield* fake.reply("core/auth/sessions:current", Reply.Success({ value: ADA_ME }));

        const first = open(fake, { subject: ADA, file: firstDisk.file, queries: [INFO] });

        const written = yield* Effect.promise(async () => {
          // Who Ada is answers first, so a save of it would be due by the time info's save runs.
          const me = follow(first.core.auth.sessions.current.watch());

          await until(() => isLive(me.now()));

          const info = follow(first.core.server.info.watch());

          await until(() => firstDisk.state.writes > 0);
          info.stop();
          me.stop();
          await first.dispose();

          return parseWritten(firstDisk.state.text);
        });

        const unlisted = memoryFile(
          fileText({
            server: fake.url,
            answers: [
              { query: ME, value: ADA_ME },
              { query: INFO, value: SERVER_THEN },
            ],
          }),
        );

        const answers = gate();

        yield* fake.handle("core/server:info", () =>
          Effect.as(Deferred.await(answers), Reply.Success({ value: SERVER_NOW })),
        );
        yield* fake.handle("core/auth/sessions:current", () =>
          Effect.as(Deferred.await(answers), Reply.Success({ value: ADA_ME })),
        );

        const second = open(fake, { subject: ADA, file: unlisted.file, queries: [INFO] });

        const later = yield* Effect.promise(async () => {
          const me = follow(second.core.auth.sessions.current.watch());
          const info = follow(second.core.server.info.watch());

          // Info's saved answer shows once the file is read; one of who Ada is would show with it.
          await until(() => isSavedShown(info.now()));
          await pause(50);

          const shown = me.seen.map((state) => state.status);

          await letThrough(answers);
          await until(() => unlisted.state.writes > 0);
          me.stop();
          info.stop();
          await second.dispose();

          return { shown, rewritten: parseWritten(unlisted.state.text) };
        });

        return { written: queriesIn(written), ...later, rewritten: queriesIn(later.rewritten) };
      }),
    );

    expect(result).toStrictEqual({ written: [INFO], shown: ["loading"], rewritten: [INFO] });
  }, 20_000);

  it.each([
    ["another release saved it", { release: "1.3.0" }, {}, true],
    ["another server saved it", { server: "http://elsewhere.home" }, {}, true],
    ["it is past its age", {}, { savedAt: Date.now() - 8 * 24 * 60 * 60 * 1000 }, false],
    ["it was saved later than now", {}, { savedAt: Date.now() + 60 * 60 * 1000 }, false],
    ["its answer no longer decodes", {}, { value: { name: 7 } }, false],
  ] as const)(
    "reads as nothing saved when %s",
    async (_, fileFields, infoFields, removed) => {
      const result = await withFake((fake) =>
        Effect.gen(function* () {
          const disk = memoryFile(
            fileText({
              server: fake.url,
              ...fileFields,
              answers: [
                { query: INFO, value: SERVER_THEN, ...infoFields },
                { query: ME, value: ADA_ME },
              ],
            }),
          );

          yield* fake.handle("core/server:info", () => Effect.never);
          yield* fake.handle("core/auth/sessions:current", () => Effect.never);

          const platform = open(fake, { subject: ADA, file: disk.file });

          return yield* Effect.promise(async () => {
            const info = follow(platform.core.server.info.watch());
            const me = follow(platform.core.auth.sessions.current.watch());

            // A file read as nothing is deleted; otherwise who Ada is shows once it is read.
            await until(() => (removed ? disk.state.removes > 0 : isSavedShown(me.now())));
            await pause(50);
            info.stop();
            me.stop();
            await platform.dispose();

            return {
              shown: info.seen.map((state) => state.status),
              removed: disk.state.text === null,
            };
          });
        }),
      );

      expect(result).toStrictEqual({ shown: ["loading"], removed });
    },
    20_000,
  );

  it.each([
    ["it isn't JSON", "{ release"],
    ["it isn't a saved-answers file", JSON.stringify({ hello: "there" })],
  ])(
    "reads as nothing saved and deletes the file when %s",
    async (_, text) => {
      const result = await withFake((fake) =>
        Effect.gen(function* () {
          const disk = memoryFile(text);

          yield* fake.handle("core/server:info", () => Effect.never);

          const platform = open(fake, { subject: ADA, file: disk.file });

          return yield* Effect.promise(async () => {
            const info = follow(platform.core.server.info.watch());

            await until(() => disk.state.removes > 0);
            info.stop();
            await platform.dispose();

            return info.seen.map((state) => state.status);
          });
        }),
      );

      expect(result).toStrictEqual(["loading"]);
    },
    20_000,
  );

  it("keeps only the answers the app chooses, of its last launch and of this one", async () => {
    const names = await withFake((fake) =>
      Effect.gen(function* () {
        const disk = memoryFile(adaFile(fake));
        const asked: Array<ReadonlyArray<string>> = [];

        yield* fake.reply("core/server:info", Reply.Success({ value: SERVER_NOW }));
        yield* fake.reply("core/auth/sessions:current", Reply.Success({ value: ADA_ME }));

        const platform = open(fake, {
          subject: ADA,
          file: disk.file,
          choose: (answers) => {
            asked.push(answers.map(({ query }) => query));

            return answers.filter(({ query }) => query === INFO);
          },
        });

        return yield* Effect.promise(async () => {
          const info = follow(platform.core.server.info.watch());

          await until(() => isLive(info.now()) && disk.state.writes > 0);

          const { writes } = disk.state;
          const me = follow(platform.core.auth.sessions.current.watch());

          // The file read held an answer to it, and this is the second one offered.
          await until(() => asked.filter((queries) => queries.includes(ME)).length > 1);

          // A write for it would come before that of a launch whose timer is set only now.
          const after = memoryFile(null);
          const later = open(fake, { subject: ADA, file: after.file });
          const other = follow(later.core.server.info.watch());

          await until(() => after.state.writes > 0);
          other.stop();
          await later.dispose();
          me.stop();
          info.stop();

          const more = disk.state.writes - writes;

          await platform.dispose();

          return { asked, more, written: queriesIn(parseWritten(disk.state.text)) };
        });
      }),
    );

    expect(names.asked[0]?.toSorted()).toStrictEqual([ME, INFO]);
    expect(names.written).toStrictEqual([INFO]);
    // What the app leaves out changes nothing in the file, so it is not written again.
    expect(names.more).toBe(0);
  });

  it("reads a file longer than its limit as nothing saved, and never writes one", async () => {
    const answer = gate();

    const result = await withFake((fake) =>
      Effect.gen(function* () {
        const disk = memoryFile(adaFile(fake));

        yield* fake.handle("core/server:info", () =>
          Effect.as(Deferred.await(answer), Reply.Success({ value: SERVER_NOW })),
        );

        const platform = open(fake, { subject: ADA, file: disk.file, maxLength: 64 });

        return yield* Effect.promise(async () => {
          const info = follow(platform.core.server.info.watch());

          // The file read is deleted; the save due after the answer deletes again, writing nothing.
          await until(() => disk.state.removes > 0);
          await letThrough(answer);
          await until(() => info.now().status === "success");
          await until(() => disk.state.removes > 1);
          info.stop();
          await platform.dispose();

          return {
            savedShown: info.seen.some(isSavedShown),
            last: info.now(),
            text: disk.state.text,
            writes: disk.state.writes,
          };
        });
      }),
    );

    expect(result).toStrictEqual({
      savedShown: false,
      last: { status: "success", data: SERVER_NOW },
      text: null,
      writes: 0,
    });
  }, 20_000);

  it("deletes saved answers at sign-out, and a save due before it never lands after", async () => {
    const left = await withFake((fake) =>
      Effect.gen(function* () {
        const disk = memoryFile(adaFile(fake));

        yield* fake.reply("core/server:info", Reply.Success({ value: SERVER_NOW }));
        yield* fake.reply("core/auth/sessions:revoke", Reply.Success({ value: null }));

        const platform = open(fake, { subject: ADA, file: disk.file });

        return yield* Effect.promise(async () => {
          const info = follow(platform.core.server.info.watch());

          await until(() => isLive(info.now()));
          await platform.session.signOut();
          await pause(1500);
          info.stop();
          await platform.dispose();

          return disk.state;
        });
      }),
    );

    expect(left).toMatchObject({ text: null, writes: 0 });
  }, 20_000);
});
