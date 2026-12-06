import { Platform, TokenStorage } from "@lar-media/sdk/effect";
import { ownClientFetch, startOwnClientProxy } from "@lar-media/sdk/testing/own-client";
import type { OwnClientProxy } from "@lar-media/sdk/testing/own-client";
import { Context, Effect, Layer, Redacted, Schema } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { join } from "node:path";

import { ExitCode } from "../cli-errors";
import { withMediaService } from "../testing/media-service";
import {
  buildCli,
  listTree,
  makeTempDir,
  permissions,
  readText,
  removeDir,
  runCli,
  startCli,
  writeExecutable,
} from "../testing/process";
import { findCoreStack } from "../testing/stack-env";

const core = findCoreStack();

const url = core?.url ?? "";

const envFile = core?.envFile ?? "";

const PASSWORD = "core-stack-password";

const id = Math.random().toString(36).slice(2, 8);

const homes: Array<string> = [];

/**
 * The stack's boundary through a proxy that names each sign-in as a client of its own, as Caddy
 * names each client, so the suite's sign-ins never share one address's budget.
 */
let proxy: OwnClientProxy | undefined;

const install = async (): Promise<Readonly<Record<string, string>>> => {
  const home = await makeTempDir("media-core-stack-");

  homes.push(home);

  return { XDG_CONFIG_HOME: home, HOME: home, LAR_CORE_SIGN_IN_URL: proxy?.url ?? "" };
};

const parse =
  <A>(schema: Schema.Codec<A, unknown>) =>
  (stdout: string): A =>
    Schema.decodeSync(Schema.fromJsonString(schema))(stdout);

const Info = parse(Schema.Struct({ hasOwner: Schema.Boolean }));

const Reset = parse(Schema.Struct({ username: Schema.String }));

const Session = parse(Schema.Struct({ username: Schema.String, kind: Schema.String }));

const Titles = parse(
  Schema.Struct({ page: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })) }),
);

const Streamed = parse(
  Schema.Struct({ title: Schema.String, url: Schema.String, mode: Schema.String }),
);

const Seeded = parse(
  Schema.Struct({
    status: Schema.Literal("success"),
    value: Schema.Array(
      Schema.Struct({ titles: Schema.Array(Schema.Struct({ titleId: Schema.String })) }),
    ),
  }),
);

/** Runs the internal function at `path` with the stack's admin key and answers its JSON reply. */
const runInternal = async (path: string, args: Schema.JsonObject) => {
  const response = await fetch(`${url}/api/function`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Convex ${core?.adminKey ?? ""}`,
    },
    body: JSON.stringify({ path, args, format: "json" }),
  });

  return response.text();
};

/** Seeds a library of `names` as movies, each with one file, that `managerId` manages and sees. */
const seedMovies = async (managerId: string, names: ReadonlyArray<string>): Promise<void> => {
  const answer = await runInternal("movies/probe:seed", {
    managerId,
    libraries: [
      { name: `cli-${id}`, titles: names.map((name) => ({ name, age: null, episodes: 0 })) },
    ],
  });

  expect(Seeded(answer).value[0]?.titles).toHaveLength(names.length);
};

const DeviceCode = parse(
  Schema.Struct({ event: Schema.Literal("device_code"), userCode: Schema.String }),
);

const setUpOwner = (username: string) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(
          Platform.layer({
            url,
            connection: "http",
            storage: TokenStorage.layerMemory,
            signIn: Platform.SignInRoute.Boundary({
              url: core?.signInUrl ?? "",
              fetch: ownClientFetch(),
            }),
          }),
        );

        yield* Context.get(context, Platform.Platform).session.signIn(
          Platform.Credentials.Setup({ username, password: Redacted.make(PASSWORD) }),
        );
      }),
    ),
  );

const login = (env: Readonly<Record<string, string>>, username: string, password = PASSWORD) =>
  runCli(["auth", "login", "--server", url, "--username", username], env, password);

let owner: Readonly<Record<string, string>>;

let ownerName = "";

describe.skipIf(core === undefined)("the Lar CLI against the core", () => {
  beforeAll(async () => {
    buildCli();
    proxy = await startOwnClientProxy(core?.signInUrl ?? "");
    owner = await install();

    const info = await runCli(["auth", "server", "info"], { ...owner, LAR_CORE_URL: url });

    if (!Info(info.stdout).hasOwner) await setUpOwner(`owner-${id}`);

    const reset = await runCli(["admin", "reset-password", "--env-file", envFile], owner, PASSWORD);

    expect(reset.code, reset.stderr).toBe(ExitCode.ok);
    ownerName = Reset(reset.stdout).username;
    expect((await login(owner, ownerName)).code).toBe(ExitCode.ok);
  }, 120_000);

  afterAll(async () => {
    await Promise.all(homes.map(removeDir));
    await proxy?.close();
  });

  it("runs movies and core commands on the one session one login saved", async () => {
    const home = await install();

    expect((await login(home, ownerName)).code).toBe(ExitCode.ok);

    const session = await runCli(["auth", "sessions", "current", "--json"], home);

    expect(session.code, session.stderr).toBe(ExitCode.ok);

    const me = parse(Schema.Struct({ userId: Schema.String }))(session.stdout);

    await seedMovies(me.userId, [`Sintel ${id}`, `Pioneer One ${id}`]);

    const titles = await runCli(["movies", "titles", "list", "--limit", "1000"], home);

    expect(titles.code, titles.stderr).toBe(ExitCode.ok);
    expect(Titles(titles.stdout).page.map((title) => title.name)).toEqual(
      expect.arrayContaining([`Sintel ${id}`, `Pioneer One ${id}`]),
    );

    const config = join(home["XDG_CONFIG_HOME"] ?? "", "lar", "sessions", "default.json");

    expect(await listTree(join(home["XDG_CONFIG_HOME"] ?? "", "lar"))).toEqual([
      "sessions",
      join("sessions", "default.json"),
    ]);
    expect(await permissions(config)).toBe(0o600);
    expect(JSON.parse(await readText(config))).toMatchObject({ url, session: {} });
  });

  it("opens a title in a local player on a stream its ticket negotiated", async () => {
    const home = await install();
    const bin = await makeTempDir("media-core-stack-bin-");
    const played = join(bin, "played");

    homes.push(bin);
    await writeExecutable(join(bin, "mpv"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${played}'\n`);
    expect((await login(home, ownerName)).code).toBe(ExitCode.ok);

    const me = parse(Schema.Struct({ userId: Schema.String }))(
      (await runCli(["auth", "sessions", "current"], home)).stdout,
    );

    await seedMovies(me.userId, [`Big Buck Bunny ${id}`]);

    const negotiated: Array<string> = [];

    const run = await withMediaService(
      (request, response) => {
        let body = "";

        request.on("data", (chunk: Buffer) => {
          body += chunk.toString();
        });
        request.on("end", () => {
          negotiated.push(`${request.url ?? ""} ${body}`);
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              mode: "direct",
              url: "http://media.local/api/playback/direct/stream?token=t",
              startSeconds: 0,
              durationSeconds: 596,
              video: { codec: "h264", width: 1920, height: 1080, dynamicRange: "sdr" },
              subtitles: [],
              expiresAt: Date.now() + 3_600_000,
            }),
          );
        });
      },
      (mediaUrl) =>
        runCli(["movies", "stream", `Big Buck Bunny ${id}`, "--open"], {
          ...home,
          LAR_SERVER_URL: mediaUrl,
          PATH: `${bin}:${process.env["PATH"] ?? ""}`,
        }),
    );

    expect(run.code, run.stderr).toBe(ExitCode.ok);
    expect(Streamed(run.stdout)).toMatchObject({ title: `Big Buck Bunny ${id}`, mode: "direct" });
    expect(negotiated).toHaveLength(1);
    expect(negotiated[0]).toMatch(/^\/api\/playback\/negotiate \{"token":"[^"]+"/u);
    expect((await readText(played)).split("\n")).toEqual([
      "--start=0",
      `--force-media-title=Big Buck Bunny ${id}`,
      "http://media.local/api/playback/direct/stream?token=t",
      "",
    ]);
  });

  it("signs in with a device code that a signed-in session approves", async () => {
    const device = await install();
    const waiting = startCli(["auth", "login", "--server", url], device);
    const { userCode } = DeviceCode(await waiting.nextErrorLine());

    const approved = await runCli(
      ["auth", "device-codes", "approve", "--user-code", userCode, "--scopes", "account"],
      owner,
    );

    expect(approved.code, approved.stderr).toBe(ExitCode.ok);

    const done = await waiting.done;

    expect(done.code, done.stderr).toBe(ExitCode.ok);

    const session = await runCli(["auth", "sessions", "current"], device);

    expect(Session(session.stdout)).toMatchObject({ username: ownerName, kind: "deviceCode" });
  }, 30_000);
});
