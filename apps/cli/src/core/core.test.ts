import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";

import * as FakeConvex from "@lar-media/sdk/testing/fake-convex";
import { jwtExpiringAt, Reply } from "@lar-media/sdk/testing/fake-convex";
import { Effect, Schema } from "effect";
import { afterAll, describe, expect, it } from "vitest";

import { ExitCode } from "../cli-errors";
import { writePrivateFile } from "../files";
import { withMediaService } from "../testing/media-service";
import { makeTempDir, readText, removeDir } from "../testing/process";
import { runInProcess, stderrRecords } from "../testing/run-cli";
import { coreGroups } from "../generated/groups";
import { availableMediaCommands } from "@lar-media/tools/commands";

import { coreEntries, isCoreGroup } from "./routes";

const home = await makeTempDir("media-core-test-");

afterAll(() => removeDir(home));

let homes = 0;

const freshHome = () => {
  homes += 1;
  const dir = join(home, String(homes));

  return { XDG_CONFIG_HOME: dir, HOME: dir };
};

const lar = (argv: ReadonlyArray<string>, env: Readonly<Record<string, string>> = freshHome()) =>
  runInProcess(argv, env);

const sessionFile = (env: Readonly<Record<string, string>>, profile = "default"): string =>
  join(env["XDG_CONFIG_HOME"] ?? "", "lar", "sessions", `${profile}.json`);

const errorCode = (stderr: string) =>
  Schema.decodeUnknownSync(Schema.Struct({ error: Schema.Struct({ code: Schema.String }) }))(
    stderrRecords(stderr).at(-1),
  ).error.code;

const withFakeCore = <A>(body: (fake: FakeConvex.FakeConvex) => Effect.Effect<A>): Promise<A> =>
  Effect.runPromise(Effect.scoped(Effect.flatMap(FakeConvex.make, body)));

const STORED = {
  token: jwtExpiringAt(Date.now() + 3_600_000, "user-1|session-1"),
  refreshToken: "refresh-1",
};

const storeSession = (env: Readonly<Record<string, string>>, url: string) =>
  Effect.promise(() =>
    writePrivateFile(sessionFile(env), JSON.stringify({ url, session: STORED })),
  );

const SessionFile = Schema.fromJsonString(
  Schema.Struct({
    url: Schema.String,
    session: Schema.optionalKey(
      Schema.Struct({ token: Schema.String, refreshToken: Schema.String }),
    ),
  }),
);

const storedFile = async (env: Readonly<Record<string, string>>) =>
  Schema.decodeSync(SessionFile)(await readText(sessionFile(env)));

describe("lar's groups", () => {
  it("lists auth, admin, movies, music, and photos in lar --help", async () => {
    const help = await lar(["--help"]);

    expect(help.code).toBe(ExitCode.ok);

    const groups = help.stdout.split("\n").flatMap((line) => {
      const [word] = line.trim().split(" ");

      return line.startsWith("  ") && word !== undefined && isCoreGroup(word) ? [word] : [];
    });

    expect(groups).toEqual(["auth", "admin", "movies", "music", "photos"]);
    expect(help.stdout).toContain("Usage: lar <group> <command> [flags]");
    expect(help.stdout).not.toContain("Usage: lar <command> [flags]");
  });

  it("lists each group's commands", async () => {
    const admin = await lar(["admin", "--help"]);

    expect(admin.code).toBe(ExitCode.ok);
    expect(admin.stdout).toContain("lar admin reset-password");
    expect(admin.stdout).toContain("lar admin users list");

    const [movies, music] = await Promise.all([lar(["movies"]), lar(["music"])]);

    expect([movies.code, movies.stdout.includes("None yet")]).toEqual([ExitCode.ok, false]);
    expect(movies.stdout).toContain("lar movies titles list");
    expect(movies.stdout).toContain("lar movies stream <title>");
    expect([music.code, music.stdout.includes("None yet")]).toEqual([ExitCode.ok, false]);
    expect(music.stdout).toContain("lar music albums list");

    expect((await lar(["admin", "users"])).stdout).not.toContain("lar admin invites");
  });

  it("answers --help for every command in every group", async () => {
    const runs = await Promise.all(
      coreEntries.map((entry) => lar([...entry.command.path.split(" "), "--help"])),
    );

    for (const [index, entry] of coreEntries.entries()) {
      expect(runs[index]?.code, entry.command.path).toBe(ExitCode.ok);
      expect(runs[index]?.stdout, entry.command.path).toContain(`Usage: lar ${entry.command.path}`);
    }
  });

  it("gives every command its own words, apart from the troubleshooting ones", () => {
    const paths = coreEntries.map((entry) => entry.command.path);

    expect(
      paths.flatMap((path) =>
        paths.flatMap((other) => (other !== path && other.startsWith(`${path} `) ? [other] : [])),
      ),
    ).toEqual([]);
    expect(new Set(paths).size).toBe(paths.length);

    const topLevel = new Set(["logs", "diagnostics", "commands", "call", "help"]);

    expect(coreGroups.filter((group) => topLevel.has(group))).toEqual([]);
  });

  it("lists every command in lar commands with its words, what it does, and its secrets", async () => {
    const listed = Schema.decodeSync(
      Schema.fromJsonString(
        Schema.Array(
          Schema.Struct({
            name: Schema.String,
            command: Schema.String,
            does: Schema.Literals(["reads", "adds", "edits", "deletes"]),
            secrets: Schema.optionalKey(
              Schema.Array(
                Schema.Struct({
                  field: Schema.String,
                  variable: Schema.String,
                  stdin: Schema.optionalKey(Schema.Literal(true)),
                }),
              ),
            ),
          }),
        ),
      ),
    )((await lar(["commands"])).stdout);

    expect(listed).toHaveLength(coreEntries.length + availableMediaCommands.length);
    expect(listed.find((entry) => entry.name === "core.accounts.users.create")).toEqual({
      name: "core.accounts.users.create",
      command: "lar admin users create",
      does: "adds",
      secrets: [{ field: "password", variable: "LAR_ARG_PASSWORD", stdin: true }],
    });
    expect(listed.find((entry) => entry.name === "auth logout")).toEqual({
      name: "auth logout",
      command: "lar auth logout",
      does: "deletes",
      secrets: [],
    });
  });

  it("lists the media service's commands in the same shape as a core command", async () => {
    const listed = Schema.decodeSync(
      Schema.fromJsonString(
        Schema.Array(
          Schema.Struct({
            name: Schema.String,
            command: Schema.String,
            kind: Schema.String,
            does: Schema.String,
            scope: Schema.String,
            refusesKeys: Schema.Boolean,
            tool: Schema.Literals(["anywhere", "household", "never"]),
            secrets: Schema.optionalKey(Schema.Array(Schema.Json)),
            args: Schema.Json,
          }),
        ),
      ),
    )((await lar(["commands"])).stdout);

    const media = listed.filter((entry) => entry.name.startsWith("media."));

    expect(media.map((entry) => entry.name)).toEqual(
      availableMediaCommands.map((command) => command.name),
    );
    const canCreate = listed.some((entry) => entry.name === "music.radio.create");

    for (const action of ["preview", "save"]) {
      expect(media.some((entry) => entry.name === `media.radioDirectory.${action}`)).toBe(
        canCreate,
      );
    }

    expect(media.find((entry) => entry.name === "media.diagnostics.logs")).toMatchObject({
      command: "lar call media.diagnostics.logs",
      kind: "action",
      does: "reads",
      scope: "admin",
      refusesKeys: false,
      tool: "anywhere",
      secrets: [],
      args: { type: "object", properties: { level: {}, grep: {} } },
    });
    expect(media.find((entry) => entry.name === "media.backups.restore")).toMatchObject({
      does: "deletes",
      scope: "admin",
      tool: "household",
    });
    expect(media.find((entry) => entry.name === "media.libraries.folders")).toMatchObject({
      scope: "admin",
    });
    expect(media.find((entry) => entry.name === "media.imports.connect")).toMatchObject({
      secrets: [{ field: "credentials", variable: "LAR_ARG_CREDENTIALS", stdin: true, json: true }],
    });
    expect((await lar(["call", "media.imports.connect", "--help"])).stdout).toContain(
      "The credentials comes from LAR_ARG_CREDENTIALS as JSON, or stdin when piped.",
    );
    expect(listed.find((entry) => entry.name === "core.accounts.users.create")).toMatchObject({
      kind: "action",
      refusesKeys: true,
      tool: "anywhere",
    });
    expect(
      listed
        .filter((entry) => entry.tool === "never" && entry.kind !== "shortcut")
        .map((entry) => entry.name),
    ).toEqual([
      "core.accounts.users.remove",
      "core.auth.apiKeys.setInternet",
      "core.auth.oauth.approve",
      "core.auth.oauth.deny",
      "core.auth.oauth.lookup",
      "core.server.agents.configure",
      "photos.trash.empty",
    ]);
  });

  it("says in a command's help where an agent may run it as a tool", async () => {
    const [configure, restore] = await Promise.all([
      lar(["admin", "agents", "configure", "--help"]),
      lar(["call", "media.backups.restore", "--help"]),
    ]);

    expect(configure.stdout).toContain("API keys refused, never an agent tool)");
    expect(restore.stdout).toContain(
      "(action, deletes, scope admin, an agent tool only at the household's address), on the media service.",
    );
  });

  it("says in a command's help what it does beside its scope", async () => {
    const [core, media] = await Promise.all([
      lar(["music", "playlists", "remove", "--help"]),
      lar(["call", "media.diagnostics.sessions", "--help"]),
    ]);

    expect(core.stdout).toContain(
      "Command music.playlists.remove (mutation, deletes, scope music:edit), on the core server.",
    );
    expect(media.stdout).toContain(
      "Command media.diagnostics.sessions (action, reads, scope movies:read), on the media service.",
    );
  });

  it("says in a hand-written command's help what it does", async () => {
    const cases = {
      "auth login": "adds",
      "auth logout": "deletes",
      "admin reset-password": "deletes",
      "movies stream": "adds",
      logs: "reads",
      "diagnostics playback": "reads",
      "diagnostics sessions": "reads",
    };

    const runs = await Promise.all(
      Object.keys(cases).map((path) => lar([...path.split(" "), "--help"])),
    );

    for (const [index, [path, does]] of Object.entries(cases).entries()) {
      expect(runs[index]?.code, path).toBe(ExitCode.ok);
      expect(runs[index]?.stdout, path).toContain(
        `Command lar ${path} (shortcut, ${does}), written in the CLI.`,
      );
    }
  });
});

describe("a core command", () => {
  it("sends yes-or-no controls as typed and rejects value words without a request", async () => {
    const env = freshHome();

    const answer = await withFakeCore((fake) =>
      Effect.gen(function* () {
        yield* storeSession(env, fake.url);
        yield* fake.reply(
          "core/connect/targets:control",
          Reply.Success({ value: { revision: 1 } }),
        );

        const runs = yield* Effect.forEach(
          [
            ["--device-id", "x", "--no-playing"],
            ["x", "--playing"],
            ["--device-id", "x", "--playing", "false"],
          ],
          (args) => Effect.promise(() => lar(["auth", "targets", "control", ...args], env)),
        );

        return {
          codes: runs.map((run) => run.code),
          sent: (yield* fake.requestsTo("core/connect/targets:control")).map((call) => call.args),
        };
      }),
    );

    expect(answer).toStrictEqual({
      codes: [ExitCode.ok, ExitCode.ok, ExitCode.usage],
      sent: [
        { deviceId: "x", playing: false },
        { deviceId: "x", playing: true },
      ],
    });
  });

  it("wires admin users suspend, reactivate, remove, and deletion-status flags cleanly", async () => {
    const env = freshHome();

    const answer = await withFakeCore((fake) =>
      Effect.gen(function* () {
        yield* storeSession(env, fake.url);
        yield* fake.reply("core/accounts/users:suspend", Reply.Success({ value: null }));
        yield* fake.reply("core/accounts/users:reactivate", Reply.Success({ value: null }));
        yield* fake.reply(
          "core/accounts/users:remove",
          Reply.Success({ value: { deletionId: "del-1", userId: "u-1" } }),
        );
        yield* fake.reply(
          "core/accounts/users:deletionStatus",
          Reply.Success({
            value: {
              deletionId: "del-1",
              userId: "u-1",
              stage: "done",
              cleaned: 12,
              startedAt: 1,
              updatedAt: 2,
              completedAt: 2,
            },
          }),
        );

        const runs = yield* Effect.forEach(
          [
            ["admin", "users", "suspend", "--user-id", "u-1"],
            ["admin", "users", "reactivate", "--user-id", "u-1"],
            ["admin", "users", "remove", "--user-id", "u-1", "--confirm-username", "sam"],
            ["admin", "users", "deletion-status", "--deletion-id", "del-1"],
          ],
          (args) => Effect.promise(() => lar(args, env)),
        );

        return {
          codes: runs.map((run) => run.code),
          suspend: (yield* fake.requestsTo("core/accounts/users:suspend")).map((c) => c.args),
          reactivate: (yield* fake.requestsTo("core/accounts/users:reactivate")).map((c) => c.args),
          remove: (yield* fake.requestsTo("core/accounts/users:remove")).map((c) => c.args),
          status: (yield* fake.requestsTo("core/accounts/users:deletionStatus")).map((c) => c.args),
        };
      }),
    );

    expect(answer).toStrictEqual({
      codes: [ExitCode.ok, ExitCode.ok, ExitCode.ok, ExitCode.ok],
      suspend: [{ userId: "u-1" }],
      reactivate: [{ userId: "u-1" }],
      remove: [{ userId: "u-1", confirmUsername: "sam" }],
      status: [{ deletionId: "del-1" }],
    });
  });

  it.each([
    {
      argv: ["auth", "targets", "control", "--device-id", "x", "y"],
      message: "--device-id and the <device-id> argument both supply device-id; use only one",
    },
    {
      argv: ["auth", "targets", "list", "stray"],
      message: "Unexpected argument; pass values with flags",
    },
  ])("rejects unconsumed words in $argv", async ({ argv, message }) => {
    const run = await lar(argv);

    expect(run.code, run.stderr).toBe(ExitCode.usage);
    expect(run.stdout).toBe("");
    expect(stderrRecords(run.stderr)).toMatchObject([{ error: { code: "usage", message } }]);
  });

  it("never prints back a word it did not expect, which may be a secret in the wrong place", async () => {
    const runs = await Promise.all([
      lar(["auth", "targets", "list", "tok-misplaced"]),
      lar(["auth", "logout", "tok-misplaced"]),
    ]);

    for (const run of runs) {
      expect(run.code, run.stderr).toBe(ExitCode.usage);
      expect(run.stderr).not.toContain("tok-misplaced");
    }
  });

  it("exits as unavailable when the core does not answer", async () => {
    const run = await lar(["auth", "server", "info"], {
      ...freshHome(),
      LAR_CORE_URL: "http://127.0.0.1:9",
    });

    expect(run.code).toBe(ExitCode.unavailable);
    expect(errorCode(run.stderr)).toBe("unavailable");
  });

  it("never takes a password on the command line", async () => {
    const asFlag = await lar(["admin", "users", "create", "bob", "--password", "secret-1"]);

    expect(asFlag.code).toBe(ExitCode.usage);

    const inJson = await lar([
      "admin",
      "users",
      "create",
      "--json",
      '{"username":"bob","password":"secret-1"}',
    ]);

    expect(inJson.code).toBe(ExitCode.usage);
    expect(inJson.stderr).toContain("LAR_ARG_PASSWORD");
  });

  it("never takes a refresh token, code, device, or link on the command line", async () => {
    const refused = await Promise.all(
      [
        ["auth", "sessions", "revoke", "--refresh-token", "token-1"],
        ["auth", "sessions", "revoke", "--json", '{"refreshToken":"token-1"}'],
        ["auth", "invites", "lookup", "--code", "mi_1.secret"],
        ["auth", "picker", "show", "--device", "dv_1.secret"],
        ["auth", "unlock-codes", "set", "--json", '{"code":"1234"}'],
      ].map((argv) => lar(argv)),
    );

    expect(refused.map((run) => run.code)).toStrictEqual(refused.map(() => ExitCode.usage));
    expect(refused[1]?.stderr).toContain("LAR_ARG_REFRESH_TOKEN");

    const clearing = await lar(["auth", "unlock-codes", "set", "--json", '{"code":null}']);

    expect(clearing.code).not.toBe(ExitCode.usage);
  });

  it("sends a refresh token from the environment", async () => {
    const answer = await withFakeCore((fake) =>
      Effect.gen(function* () {
        yield* fake.reply(
          "core/auth/sessions:revoke",
          Reply.Success({ value: { confirmed: true } }),
        );

        const env = { ...freshHome(), LAR_CORE_URL: fake.url };

        const revoke = yield* Effect.promise(() =>
          lar(["auth", "sessions", "revoke"], { ...env, LAR_ARG_REFRESH_TOKEN: "token-1" }),
        );

        return {
          revoke: revoke.code,
          sent: (yield* fake.requestsTo("core/auth/sessions:revoke")).map((call) => call.args),
        };
      }),
    );

    expect(answer).toStrictEqual({ revoke: ExitCode.ok, sent: [{ refreshToken: "token-1" }] });
  });

  it("signs out and says so when the core ended the session", async () => {
    const env = freshHome();

    const answer = await withFakeCore((fake) =>
      Effect.gen(function* () {
        yield* storeSession(env, fake.url);
        yield* fake.reply(
          "core/auth/sessions:current",
          Reply.Failure({ code: "unauthenticated", message: "This session has ended" }),
        );
        yield* fake.reply("auth:signIn", Reply.Success({ value: { tokens: null } }));

        const run = yield* Effect.promise(() => lar(["auth", "sessions", "current"], env));

        return { run, url: fake.url };
      }),
    );

    expect(answer.run.code).toBe(ExitCode.unauthenticated);
    expect(errorCode(answer.run.stderr)).toBe("not_logged_in");
    expect(await storedFile(env)).toEqual({ url: answer.url });
  });

  it("keeps the stored session when a new sign-in fails", async () => {
    const env = { ...freshHome(), LAR_PASSWORD: "wrong-password" };

    const answer = await withFakeCore((fake) =>
      Effect.gen(function* () {
        yield* storeSession(env, fake.url);
        yield* fake.reply(
          "auth:signIn",
          Reply.Failure({ code: "unauthenticated", message: "Wrong username or password" }),
        );

        const run = yield* Effect.promise(() =>
          lar(["auth", "login", "--server", fake.url, "--username", "ada"], env),
        );

        return {
          run,
          url: fake.url,
          signOuts: (yield* fake.requestsTo("core/auth/sessions:revoke")).length,
        };
      }),
    );

    expect(answer.run.code).toBe(ExitCode.unauthenticated);
    expect(answer.signOuts).toBe(0);
    expect(await storedFile(env)).toEqual({ url: answer.url, session: STORED });
  });

  it("signs out the stored session even while LAR_CORE_API_KEY is set", async () => {
    const env = freshHome();

    const answer = await withFakeCore((fake) =>
      Effect.gen(function* () {
        yield* storeSession(env, fake.url);
        yield* fake.reply(
          "core/auth/sessions:revoke",
          Reply.Success({ value: { confirmed: true } }),
        );

        const run = yield* Effect.promise(() =>
          lar(["auth", "logout"], { ...env, LAR_CORE_API_KEY: "mk_1.secret" }),
        );

        return {
          run,
          url: fake.url,
          signOuts: (yield* fake.requestsTo("core/auth/sessions:revoke")).length,
        };
      }),
    );

    expect(answer.run.code).toBe(ExitCode.ok);
    expect(answer.signOuts).toBe(1);
    expect(await storedFile(env)).toEqual({ url: answer.url });
  });

  it("reads a bare --json as JSON output, but never past --", async () => {
    const env = freshHome();

    const sent = await withFakeCore((fake) =>
      Effect.gen(function* () {
        yield* storeSession(env, fake.url);
        yield* fake.reply("movies/titles:search", Reply.Success({ value: [] }));

        const runs = yield* Effect.forEach(
          [
            ["movies", "titles", "search", "--", "--json"],
            ["movies", "titles", "search", "--json", '{"query":"-foo"}'],
            ["movies", "titles", "search", "--query=--json"],
            ["movies", "titles", "search", "alien", "--json"],
          ],
          (argv) => Effect.promise(() => lar(argv, env)),
        );

        return {
          codes: runs.map((run) => run.code),
          args: (yield* fake.requestsTo("movies/titles:search")).map((call) => call.args),
        };
      }),
    );

    expect(sent).toStrictEqual({
      codes: [ExitCode.ok, ExitCode.ok, ExitCode.ok, ExitCode.ok],
      args: [{ query: "--json" }, { query: "-foo" }, { query: "--json" }, { query: "alien" }],
    });
  });

  it("lets --limit and --cursor override a page given in --json", async () => {
    const env = freshHome();

    const pages = await withFakeCore((fake) =>
      Effect.gen(function* () {
        yield* storeSession(env, fake.url);
        yield* fake.reply(
          "core/accounts/users:list",
          Reply.Success({ value: { page: [], continueCursor: "end", isDone: true } }),
        );
        yield* Effect.promise(() =>
          lar(
            [
              "admin",
              "users",
              "list",
              "--json",
              '{"paginationOpts":{"numItems":5,"cursor":null}}',
              "--cursor",
              "abc",
            ],
            env,
          ),
        );
        yield* Effect.promise(() => lar(["admin", "users", "list"], env));

        return (yield* fake.requestsTo("core/accounts/users:list")).map((request) => request.args);
      }),
    );

    expect(pages).toEqual([
      { paginationOpts: { numItems: 5, cursor: "abc" } },
      { paginationOpts: { numItems: 100, cursor: null } },
    ]);
  });

  it.each([
    {
      argv: ["auth", "sessions", "list"],
      fn: "core/auth/sessions:list",
      row: {
        sessionId: "s1",
        kind: "password",
        name: "Firefox",
        device: null,
        scopes: ["account"],
        signedInAt: 1_760_000_000_000,
        expiresAt: 1_770_000_000_000,
        current: true,
      },
      header: /^SESSION ID\s+KIND\s+NAME\s+DEVICE\s+SIGNED IN AT\s+EXPIRES AT\s+CURRENT$/u,
    },
    {
      argv: ["admin", "backups", "list"],
      fn: "core/server/backups:list",
      row: {
        id: "b1",
        fileName: "media-1.zip",
        sizeBytes: 1024,
        trigger: "nightly",
        takenAt: 1_760_000_000_000,
      },
      header: /^ID\s+FILE NAME\s+SIZE BYTES\s+TRIGGER\s+TAKEN AT$/u,
    },
  ])("prints $argv as a table for people", async ({ argv, fn, row, header }) => {
    const env = freshHome();

    const run = await withFakeCore((fake) =>
      Effect.gen(function* () {
        yield* storeSession(env, fake.url);
        yield* fake.reply(
          fn,
          Reply.Success({ value: { page: [row], continueCursor: "c", isDone: true } }),
        );

        return yield* Effect.promise(() => lar([...argv, "--human"], env));
      }),
    );

    expect(run.code).toBe(ExitCode.ok);
    expect(run.stdout.split("\n").map((line) => line.trim())).toContainEqual(
      expect.stringMatching(header),
    );
  });
});

const answering =
  (status: number, body: string, seen: Array<string>) =>
  (request: IncomingMessage, response: ServerResponse): void => {
    let text = "";

    request.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
    });
    request.on("end", () => {
      seen.push(`${request.headers.authorization ?? ""} ${text}`);
      response.writeHead(status, { "content-type": "application/json" });
      response.end(body);
    });
  };

describe("lar admin reset-password", () => {
  const RESET = {
    ...freshHome(),
    LAR_CORE_ADMIN_KEY: "admin-key-1",
    LAR_ARG_PASSWORD: "new-password",
  };

  it("runs the host function with the admin key and prints whose password it set", async () => {
    const seen: Array<string> = [];

    const run = await withMediaService(
      answering(200, JSON.stringify({ status: "success", value: { username: "lucia" } }), seen),
      (url) => lar(["admin", "reset-password", "lucia"], { ...RESET, LAR_CORE_URL: url }),
    );

    expect(run.code).toBe(ExitCode.ok);
    expect(JSON.parse(run.stdout)).toEqual({ username: "lucia" });
    expect(seen).toEqual([
      'Convex admin-key-1 {"path":"core/accounts/host:resetPassword","args":{"username":"lucia","password":"new-password"},"format":"json"}',
    ]);
  });

  it("keeps the core's refusal code, and refuses a key the core does not accept", async () => {
    const missing = await withMediaService(
      answering(
        560,
        JSON.stringify({
          status: "error",
          errorMessage: "No user nobody",
          errorData: { code: "not_found", message: "No user nobody" },
        }),
        [],
      ),
      (url) => lar(["admin", "reset-password", "nobody"], { ...RESET, LAR_CORE_URL: url }),
    );

    expect(missing.code).toBe(ExitCode.notFound);

    const refused = await withMediaService(answering(401, "{}", []), (url) =>
      lar(["admin", "reset-password"], { ...RESET, LAR_CORE_URL: url }),
    );

    expect(refused.code).toBe(ExitCode.unauthenticated);
  });

  it("reads the admin key from an env file, export lines and quotes included", async () => {
    const env = freshHome();
    const envFile = join(env.HOME, "core.env");

    const run = await withMediaService(
      answering(200, JSON.stringify({ status: "success", value: { username: "owner" } }), []),
      async (url) => {
        await writePrivateFile(
          envFile,
          `export CONVEX_SELF_HOSTED_URL="${url}"\nCONVEX_SELF_HOSTED_ADMIN_KEY='admin-key-1'\n`,
        );

        return lar(["admin", "reset-password", "--env-file", envFile], {
          ...env,
          LAR_ARG_PASSWORD: "new-password",
        });
      },
    );

    expect(run.code, run.stderr).toBe(ExitCode.ok);
    expect(JSON.parse(run.stdout)).toEqual({ username: "owner" });
  });

  it("refuses more than one user", async () => {
    const run = await lar(["admin", "reset-password", "lucia", "bob"], RESET);

    expect(run.code).toBe(ExitCode.usage);
  });

  it("asks where the admin key is, never taking the backend's from the environment", async () => {
    const run = await lar(["admin", "reset-password", "lucia"], {
      ...freshHome(),
      LAR_ARG_PASSWORD: "new-password",
      CONVEX_SELF_HOSTED_URL: "http://127.0.0.1:3210",
      CONVEX_SELF_HOSTED_ADMIN_KEY: "media-admin-key",
    });

    expect(run.code).toBe(ExitCode.usage);
    expect(run.stderr).toContain("--env-file");
  });
});
