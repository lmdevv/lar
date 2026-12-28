import { serverFunctions } from "@lar-media/contracts/server-functions";
import type { ServerReport } from "@lar-media/contracts/server-functions";
import { EpochMillis } from "@lar-media/contracts/units";
import { Platform, TokenStorage } from "@lar-media/sdk/effect";
import { ownClientFetch, startOwnClientProxy } from "@lar-media/sdk/testing/own-client";
import type { OwnClientProxy } from "@lar-media/sdk/testing/own-client";
import { Context, Effect, Layer, Redacted, Schema } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createHash } from "node:crypto";
import { join } from "node:path";

import { ExitCode } from "../cli-errors";
import { answerOf, connectMcp } from "../testing/mcp-client";
import { withMediaService } from "../testing/media-service";
import {
  appendText,
  buildCli,
  listTree,
  lockFolder,
  makeFolder,
  makeTempDir,
  permissions,
  readText,
  removeDir,
  runCli,
  runSdkScript,
  startCli,
  writeExecutable,
  writeText,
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

const Users = parse(
  Schema.Struct({
    page: Schema.Array(Schema.Struct({ username: Schema.String, role: Schema.String })),
  }),
);

const Created = parse(Schema.Struct({ userId: Schema.String }));

const Room = parse(
  Schema.Struct({ usedBytes: Schema.Finite, limitBytes: Schema.NullOr(Schema.Finite) }),
);

const Session = parse(Schema.Struct({ username: Schema.String, kind: Schema.String }));

const SignedIn = parse(
  Schema.Struct({ session: Schema.Struct({ username: Schema.String, kind: Schema.String }) }),
);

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
const seedMovies = async (
  managerId: string,
  names: ReadonlyArray<string>,
): Promise<ReadonlyArray<{ readonly titleId: string }>> => {
  const answer = await runInternal("movies/probe:seed", {
    managerId,
    libraries: [
      { name: `cli-${id}`, titles: names.map((name) => ({ name, age: null, episodes: 0 })) },
    ],
  });

  const titles = Seeded(answer).value[0]?.titles ?? [];

  expect(titles).toHaveLength(names.length);

  return titles;
};

const Answered = <A>(value: Schema.Codec<A, unknown>) =>
  parse(Schema.Struct({ status: Schema.Literal("success"), value }));

/** Reports `report` to the core as a new media server, signed in with a key of its own. */
const reportStatus = async (report: ServerReport): Promise<void> => {
  const serviceId = Answered(Schema.String)(
    await runInternal("core/accounts/host:createService", { name: `media server ${id}` }),
  ).value;

  const { key } = Answered(Schema.Struct({ key: Schema.String }))(
    await runInternal("core/auth/apiKeys:issueServiceKey", { serviceId }),
  ).value;

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(
          Platform.layerClient({
            url,
            connection: "http",
            storage: TokenStorage.layerMemory,
            signIn: Platform.SignInRoute.Boundary({
              url: core?.signInUrl ?? "",
              fetch: ownClientFetch(),
            }),
          }),
        );

        const client = Context.get(context, Platform.Client);

        yield* client.session.signIn(Platform.Credentials.ApiKey({ key: Redacted.make(key) }));
        yield* client.run(serverFunctions.reportStatus, [report]);
      }),
    ),
  );
};

const Status = parse(
  Schema.Struct({
    version: Schema.String,
    transcoding: Schema.Struct({
      devices: Schema.Array(Schema.Struct({ domain: Schema.String, node: Schema.String })),
      capabilities: Schema.Array(
        Schema.Struct({
          key: Schema.String,
          status: Schema.String,
          quarantineEndsAt: Schema.Union([Schema.Finite, Schema.String, Schema.Null]),
        }),
      ),
    }),
  }),
);

const Enrolled = parse(Schema.Struct({ deviceId: Schema.String, device: Schema.String }));

const DeviceCode = parse(
  Schema.Struct({ event: Schema.Literal("device_code"), userCode: Schema.String }),
);

const errorCode = (stderr: string): string =>
  parse(Schema.Struct({ error: Schema.Struct({ code: Schema.String }) }))(
    stderr.trimEnd().split("\n").at(-1) ?? "",
  ).error.code;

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

const Uploads = parse(
  Schema.Struct({
    uploaded: Schema.Finite,
    had: Schema.Finite,
    restored: Schema.Finite,
    skipped: Schema.Finite,
    failed: Schema.Array(
      Schema.Struct({ path: Schema.String, code: Schema.String, message: Schema.String }),
    ),
  }),
);

/** What a media server says of a file: take it, the vault has it, or a refusal. */
type UploadAnswer = "send" | "had" | "restored" | keyof typeof REFUSALS;

const REFUSALS = {
  invalid: { status: 400, code: "invalid_args", message: "Refused" },
  nowhere: { status: 404, code: "not_found", message: "Refused" },
  limited: {
    status: 409,
    code: "conflict",
    message: "This doesn't fit in the 5 GB your photos may take.",
  },
  full: {
    status: 507,
    code: "rate_limited",
    message: "The server's disk has no room for this file",
  },
  unmounted: {
    status: 507,
    code: "internal",
    message: "The server's photos folder is not the one it keeps photos in. Is its disk mounted?",
  },
} as const;

const FileName = parse(
  Schema.Struct({ name: Schema.String, bytes: Schema.Finite, sha256: Schema.String }),
);

const sha256Of = (text: string): string => createHash("sha256").update(text).digest("hex");

/** How a test's media server takes files, and what it does as they come. */
interface UploadServer {
  readonly chunkBytes?: number;
  readonly onChunk?: () => Promise<void>;
}

/**
 * Serves the upload routes while `use` runs, by what `answers` says of each file, and has a file
 * once its bytes came and hash to what it was told. Answers what `use` did, the names of the files
 * it was asked to take, the bytes of each it has, once for each time they came, and how many
 * unfinished uploads were given up.
 */
const withUploads = async <A>(
  answers: (name: string) => UploadAnswer,
  use: (mediaUrl: string) => Promise<A>,
  { chunkBytes = 1_000_000, onChunk = () => Promise.resolve() }: UploadServer = {},
): Promise<{
  readonly result: A;
  readonly asked: ReadonlyArray<string>;
  readonly received: ReadonlyArray<string>;
  readonly cancelled: number;
}> => {
  const asked: Array<string> = [];

  let cancelled = 0;

  const received: Array<string> = [];
  const has = new Set<string>();

  const uploads = new Map<
    string,
    { readonly bytes: number; readonly sha256: string; had: string }
  >();

  const result = await withMediaService((request, response) => {
    let body = "";

    const reply = (status: number, value: Schema.Json) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };

    request.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    request.on("end", () => {
      if (request.method === "DELETE") {
        if (!uploads.delete(request.url?.split("/").at(-1) ?? "")) {
          throw new Error("An upload that was started is given up");
        }

        cancelled += 1;
        reply(200, { kind: "cancelled" });

        return;
      }

      if (request.method === "PATCH") {
        const upload = uploads.get(request.url?.split("/").at(-1) ?? "");

        if (upload === undefined) throw new Error("A chunk comes for an upload that was started");

        upload.had += body;

        const answer = () => {
          if (upload.had.length < upload.bytes) {
            reply(200, { kind: "more", offset: upload.had.length });
          } else if (sha256Of(upload.had) === upload.sha256) {
            has.add(upload.sha256);
            received.push(upload.had);
            reply(200, { kind: "done", photoId: "p", had: false, restored: false });
          } else {
            reply(422, { code: "invalid_args", message: "Not the file" });
          }
        };

        void onChunk().then(answer);

        return;
      }

      const file = FileName(body);
      const answer = has.has(file.sha256) ? "had" : answers(file.name);

      asked.push(file.name);

      if (answer === "send") {
        const uploadId = `u${String(uploads.size)}`;

        uploads.set(uploadId, { bytes: file.bytes, sha256: file.sha256, had: "" });
        reply(200, { kind: "send", uploadId, offset: 0, chunkBytes });
      } else if (answer === "had" || answer === "restored") {
        reply(200, { kind: "have", photoId: "p", restored: answer === "restored" });
      } else {
        const { status, code, message } = REFUSALS[answer];

        reply(status, { code, message });
      }
    });
  }, use);

  return { result, asked, received, cancelled };
};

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

  it("builds a playlist on one SDK session and releases only the API-key session", async () => {
    const home = await install();
    expect((await login(home, ownerName)).code).toBe(ExitCode.ok);

    const current = async () =>
      parse(Schema.Struct({ userId: Schema.String, sessionId: Schema.String }))(
        (await runCli(["auth", "sessions", "current"], home)).stdout,
      );

    const me = await current();
    const query = `Clouds${id}`;
    const items = ["One", "Two"].map((track) => ({ name: `${query} ${track}`, explicit: false }));
    Answered(Schema.Array(Schema.Struct({ libraryId: Schema.String })))(
      await runInternal("music/probe:seed", {
        managerId: me.userId,
        libraries: [{ name: query, items }],
      }),
    );

    const issued = await runCli(
      ["auth", "api-keys", "create", "--name", query, "--scopes", "music:read,music:edit"],
      home,
    );

    const { key } = parse(Schema.Struct({ key: Schema.String }))(issued.stdout);

    const script = `
      import assert from "node:assert/strict";
      import { withLar } from "@lmdevv/lar/sdk";

      await withLar(async lar => {
        const before = await lar.core.auth.sessions.current();
        const { tracks } = await lar.music.library.search({ query: process.env.QUERY });
        assert.equal(tracks.length, 2);
        const { playlistId } = await lar.music.playlists.create({
          name: process.env.QUERY,
          trackIds: tracks.map(track => track.id),
        });
        const playlist = await lar.music.playlists.get({ playlistId });
        assert.equal(playlist.trackCount, 2);
        const after = await lar.core.auth.sessions.current();
        assert.equal(after.sessionId, before.sessionId);
        console.log(after.kind);
      });
    `;

    const run = (apiKey: string) =>
      runSdkScript(script, { ...home, QUERY: query, LAR_CORE_API_KEY: apiKey });

    expect((await run("")).trim()).toBe("password");
    expect((await run(key)).trim()).toBe("apiKey");
    expect(await current()).toEqual(me);
    const listed = await runCli(["auth", "sessions", "list", "--limit", "200"], home);

    const { page } = parse(
      Schema.Struct({ page: Schema.Array(Schema.Struct({ name: Schema.NullOr(Schema.String) })) }),
    )(listed.stdout);

    expect(page.map((row) => row.name)).not.toContain(query);
  }, 60_000);

  it("clears a title metadata override with only --clear", async () => {
    const session = await runCli(["auth", "sessions", "current", "--json"], owner);
    const me = parse(Schema.Struct({ userId: Schema.String }))(session.stdout);
    const name = `Clearable title ${id}`;
    const override = `Edited title ${id}`;

    const [title] = await seedMovies(me.userId, [name]);

    if (title === undefined) throw new Error("no title seeded");

    const { titleId } = title;

    const nameOf = async () => {
      const result = await runCli(["movies", "titles", "get", "--title-id", titleId], owner);

      expect(result.code, result.stderr).toBe(ExitCode.ok);

      return parse(Schema.Struct({ name: Schema.String }))(result.stdout).name;
    };

    const edit = ["movies", "metadata", "edit", "--title-id", titleId];
    const set = await runCli([...edit, "--set", JSON.stringify({ name: override })], owner);

    expect(set.code, set.stderr).toBe(ExitCode.ok);
    expect(await nameOf()).toBe(override);

    const cleared = await runCli([...edit, "--clear", "name"], owner);

    expect(cleared.code, cleared.stderr).toBe(ExitCode.ok);
    expect(await nameOf()).toBe(name);
  }, 30_000);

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

  it("prints the codec a transcoded stream sends, where its stages run, and why its chain changed", async () => {
    const home = await install();

    expect((await login(home, ownerName)).code).toBe(ExitCode.ok);

    const me = parse(Schema.Struct({ userId: Schema.String }))(
      (await runCli(["auth", "sessions", "current"], home)).stdout,
    );

    await seedMovies(me.userId, [`Sintel ${id}`]);

    const transcode = {
      stages: [
        { op: "decode", domain: "qsv", impl: "decode.qsv" },
        { op: "move", domain: "qsv", impl: "move.qsv>cpu", move: { from: "qsv", to: "cpu" } },
        { op: "tonemap", domain: "cpu", impl: "tonemap.cpu" },
        { op: "move", domain: "qsv", impl: "move.cpu>qsv", move: { from: "cpu", to: "qsv" } },
        { op: "encode", domain: "qsv", impl: "encode.qsv" },
      ],
      changes: [
        {
          at: Date.now(),
          generation: 2,
          cause: "capability",
          excluded: ["tonemap.qsv"],
          reason: "reproduced",
        },
      ],
    };

    const answer = {
      mode: "transcode-qsv",
      url: "http://media.local/media/hls/s/2/index.m3u8?token=t",
      streamId: "stream-0123456789abcde",
      generation: 2,
      startSeconds: 0,
      durationSeconds: 888,
      video: { codec: "hevc", width: 1920, height: 1080, dynamicRange: "sdr" },
      transcode,
      subtitles: [],
      expiresAt: Date.now() + 3_600_000,
    };

    const streamed = (format: ReadonlyArray<string>) =>
      withMediaService(
        (_request, response) => {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify(answer));
        },
        (mediaUrl) =>
          runCli(["movies", "stream", `Sintel ${id}`, ...format], {
            ...home,
            LAR_SERVER_URL: mediaUrl,
          }),
      );

    const json = await streamed([]);

    expect(json.code, json.stderr).toBe(ExitCode.ok);
    expect(JSON.parse(json.stdout)).toMatchObject({ mode: "transcode-qsv", transcode });

    const human = await streamed(["--human"]);

    expect(human.code, human.stderr).toBe(ExitCode.ok);
    expect(human.stdout.trimEnd().split("\n")).toEqual([
      `Sintel ${id} (transcode-qsv, HEVC, from 0:00)`,
      "stages: Decode · QSV, Move · QSV → CPU, Tone map · CPU, Move · CPU → QSV, Encode · QSV",
      "changed: generation 2 · stage failed · off tonemap.qsv · probe failed too",
      answer.url,
    ]);
  });

  it("uploads a folder's photos, sends none twice, and says which failed", async () => {
    const home = await install();
    const folder = await makeTempDir("media-photos-upload-");

    homes.push(folder);

    expect((await login(home, ownerName)).code).toBe(ExitCode.ok);

    const names = [
      "a.jpg",
      "b.HEIC",
      "large.jpg",
      "trashed.jpg",
      "refused.jpg",
      "notes.txt",
      ".hidden.jpg",
    ];

    await Promise.all(names.map((name) => writeExecutable(join(folder, name), `bytes of ${name}`)));

    await writeExecutable(join(folder, "copy of a.jpg"), "bytes of a.jpg");
    await writeExecutable(join(folder, "empty.jpg"), "");

    const run = (args: ReadonlyArray<string>, answers: (name: string) => UploadAnswer) =>
      withUploads(answers, (mediaUrl) =>
        runCli(["photos", "upload", ...args], { ...home, LAR_SERVER_URL: mediaUrl }),
      );

    // One that does not fit in the person's limit is refused alone: others may be there already.
    const special = new Map<string, UploadAnswer>([
      ["trashed.jpg", "restored"],
      ["refused.jpg", "invalid"],
      ["large.jpg", "limited"],
    ]);

    const first = await run([folder, "--json"], (name) => special.get(name) ?? "send");

    expect(first.result.code, first.result.stderr).toBe(ExitCode.failed);
    expect(errorCode(first.result.stderr)).toBe("uploads_failed");
    const { failed, ...counts } = Uploads(first.result.stdout);

    expect(counts).toEqual({ uploaded: 2, had: 1, restored: 1, skipped: 1 });
    expect(failed.toSorted((one, other) => (one.path < other.path ? -1 : 1))).toEqual([
      { path: join(folder, "empty.jpg"), code: "invalid_args", message: "This file is empty" },
      { path: join(folder, "large.jpg"), code: "conflict", message: REFUSALS.limited.message },
      { path: join(folder, "refused.jpg"), code: "invalid_args", message: "Refused" },
    ]);
    expect(first.received.toSorted()).toEqual(["bytes of a.jpg", "bytes of b.HEIC"]);

    const human = await run([join(folder, "a.jpg"), "--human"], () => "had");

    expect(human.result.code, human.result.stderr).toBe(ExitCode.ok);
    expect(human.result.stdout.trimEnd().split("\n")).toEqual([
      "Uploaded 0 files",
      "1 already in your vault",
    ]);

    const missing = await run([join(folder, "nowhere")], () => "send");
    const notes = await run([join(folder, "notes.txt")], () => "send");
    const none = await run([], () => "send");

    expect([missing, notes, none].map(({ result }) => result.code)).toEqual([
      ExitCode.usage,
      ExitCode.usage,
      ExitCode.usage,
    ]);
  });

  it("stops at once when the server can take no file at all", async () => {
    const home = await install();
    const folder = await makeTempDir("media-photos-none-");
    const names = Array.from({ length: 20 }, (_, index) => `${String(index)}.jpg`);

    homes.push(folder);
    expect((await login(home, ownerName)).code).toBe(ExitCode.ok);
    await Promise.all(names.map((name) => writeText(join(folder, name), `bytes of ${name}`)));

    const run = async (answer: UploadAnswer) => {
      const { result, asked } = await withUploads(
        () => answer,
        (mediaUrl) =>
          runCli(["photos", "upload", folder, "--json"], { ...home, LAR_SERVER_URL: mediaUrl }),
      );

      expect(Uploads(result.stdout)).toMatchObject({ uploaded: 0, failed: [] });
      // As many as it sends at once.
      expect(asked.length).toBeLessThanOrEqual(4);

      return result;
    };

    const [full, unmounted, nowhere] = [
      await run("full"),
      await run("unmounted"),
      await run("nowhere"),
    ];

    expect(full.code).toBe(ExitCode.rateLimited);
    expect(full.stderr).toContain(REFUSALS.full.message);
    expect(unmounted.code).toBe(ExitCode.failed);
    expect(unmounted.stderr).toContain(REFUSALS.unmounted.message);
    expect(nowhere.code).toBe(ExitCode.failed);
    expect(nowhere.stderr).toContain("Nothing takes photo uploads at this address");
  });

  it("goes on past a folder it cannot read and one that is gone, and names each", async () => {
    const home = await install();
    const folder = await makeTempDir("media-photos-walk-");
    const locked = join(folder, "b locked");
    const gone = join(folder, "c gone");

    homes.push(folder);
    expect((await login(home, ownerName)).code).toBe(ExitCode.ok);
    await Promise.all([makeFolder(locked), makeFolder(gone)]);

    // More than are sent at once, so the first is sent before the walk comes to the folders.
    const before = Array.from({ length: 12 }, (_, index) => `a${String(index + 10)}.jpg`);

    await Promise.all(
      [...before, "b locked/hidden.jpg", "c gone/lost.jpg", "d.jpg"].map((name) =>
        writeText(join(folder, name), `bytes of ${name}`),
      ),
    );
    await lockFolder(locked, true);

    const { result, asked } = await withUploads(
      () => "send",
      (mediaUrl) =>
        runCli(["photos", "upload", folder, "--json"], { ...home, LAR_SERVER_URL: mediaUrl }),
      { onChunk: () => removeDir(gone) },
    );

    await lockFolder(locked, false);

    expect(result.code, result.stderr).toBe(ExitCode.failed);
    expect(asked.toSorted()).toEqual([...before, "d.jpg"]);

    const { failed, uploaded } = Uploads(result.stdout);

    expect(uploaded).toBe(13);
    expect(failed).toEqual([
      { path: locked, code: "unreadable", message: "This folder cannot be read (EACCES)" },
      { path: gone, code: "unreadable", message: "This folder cannot be read (ENOENT)" },
    ]);
  });

  it("makes no photo of a file that changes while it is hashed or sent", async () => {
    const home = await install();
    const folder = await makeTempDir("media-photos-change-");
    const path = join(folder, "clip.mp4");

    homes.push(folder);
    expect((await login(home, ownerName)).code).toBe(ExitCode.ok);

    const run = async (server: UploadServer) =>
      withUploads(
        () => "send",
        (mediaUrl) =>
          runCli(["photos", "upload", path, "--json"], { ...home, LAR_SERVER_URL: mediaUrl }),
        server,
      );

    const changed = {
      uploaded: 0,
      failed: [
        {
          path,
          code: "changed",
          message: "This file changed while it was uploaded; upload it again",
        },
      ],
    };

    await writeText(path, "0123456789");

    const grown = await run({ chunkBytes: 4, onChunk: () => appendText(path, "more") });

    await writeText(path, "0123456789");

    const edited = await run({ chunkBytes: 4, onChunk: () => writeText(path, "9876543210") });

    for (const { result, asked, received, cancelled } of [grown, edited]) {
      expect(Uploads(result.stdout)).toMatchObject(changed);
      expect(asked).toEqual(["clip.mp4"]);
      expect(received).toEqual([]);
      expect(cancelled).toBe(1);
    }

    await writeText(path, "0".repeat(64 * 1024 * 1024));

    const growing = setInterval(() => void appendText(path, "more"), 1);
    const hashing = await run({}).finally(() => clearInterval(growing));

    expect(Uploads(hashing.result.stdout)).toMatchObject(changed);
    expect(hashing.asked).toEqual([]);
    expect(hashing.cancelled).toBe(0);
  });

  it("sends a photo that is there three times once, though the first was refused", async () => {
    const home = await install();
    const folder = await makeTempDir("media-photos-twins-");

    homes.push(folder);
    expect((await login(home, ownerName)).code).toBe(ExitCode.ok);

    const names = ["a.jpg", "b.jpg", "c.jpg"];

    await Promise.all(names.map((name) => writeText(join(folder, name), "the same bytes")));

    let refusals = 0;

    const { result, received } = await withUploads(
      () => {
        refusals += 1;

        return refusals === 1 ? "invalid" : "send";
      },
      (mediaUrl) =>
        runCli(["photos", "upload", folder, "--json"], { ...home, LAR_SERVER_URL: mediaUrl }),
    );

    expect(Uploads(result.stdout)).toMatchObject({ uploaded: 1, had: 1 });
    expect(received).toEqual(["the same bytes"]);
  });

  it("shows an admin the media server's transcoding report as JSON and as tables", async () => {
    const at = EpochMillis.make(Date.now() - 60_000);
    const version = `0.0.0-${id}`;

    await reportStatus({
      version,
      activeStreams: 1,
      runsAwaitingExit: 0,
      startedAt: at,
      transcoding: {
        build: { version: "9.0.2", kernel: "6.18.63", checkedAt: at },
        devices: [
          {
            domain: "qsv",
            node: "renderD128",
            opened: true,
            pci: "8086:56a5 rev 05",
            kernelDriver: "i915",
            userDriver: "Intel iHD driver 26.3.5",
            checkedAt: at,
          },
        ],
        capabilities: [
          {
            key: "decode.qsv:h264/yuv420p10le",
            domain: "qsv",
            status: "unsupported",
            source: "probe",
            checkedAt: at,
            reason: "refused",
            quarantineEndsAt: null,
          },
          {
            key: "encode.qsv:h264/8/cbr",
            domain: "qsv",
            status: "unknown",
            source: "probe",
            checkedAt: at,
            reason: "passed",
            quarantineEndsAt: "restart",
          },
        ],
      },
    });

    const json = await runCli(["admin", "server", "status"], owner);

    expect(json.code, json.stderr).toBe(ExitCode.ok);
    expect(Status(json.stdout)).toMatchObject({
      version,
      transcoding: {
        devices: [{ domain: "qsv", node: "renderD128" }],
        capabilities: [
          { key: "decode.qsv:h264/yuv420p10le", status: "unsupported", quarantineEndsAt: null },
          { key: "encode.qsv:h264/8/cbr", status: "unknown", quarantineEndsAt: "restart" },
        ],
      },
    });

    const human = await runCli(["admin", "server", "status", "--human"], owner);
    const lines = human.stdout.split("\n");

    expect(human.code, human.stderr).toBe(ExitCode.ok);
    expect(lines).toContain("transcoding:");
    expect(
      lines.some((line) => /^\s+KEY\s+DOMAIN\s+STATUS\s+SOURCE\s+CHECKED AT\s+REASON/u.test(line)),
    ).toBe(true);
    expect(
      lines.some((line) =>
        /decode\.qsv:h264\/yuv420p10le\s+qsv\s+unsupported\s+probe\s+\S+ \S+\s+refused/u.test(line),
      ),
    ).toBe(true);
    expect(lines.some((line) => /encode\.qsv:h264\/8\/cbr .*restart$/u.test(line))).toBe(true);
  });

  it("lists the core's users as its owner", async () => {
    const users = await runCli(["admin", "users", "list", "--limit", "1000"], owner);

    expect(users.code, users.stderr).toBe(ExitCode.ok);
    expect(Users(users.stdout).page).toContainEqual({ username: ownerName, role: "owner" });
  });

  it("limits how much room a person's photos take, and lifts it, as they see too", async () => {
    const username = `limited-${id}`;

    const created = await runCli(["admin", "users", "create", username], {
      ...owner,
      LAR_ARG_PASSWORD: PASSWORD,
    });

    const { userId } = Created(created.stdout);
    const home = await install();
    const limit = ["admin", "photo-storage", "set-limit", "--user-id", userId, "--bytes"];

    expect((await login(home, username)).code).toBe(ExitCode.ok);

    const set = await runCli([...limit, "50000000000"], owner);

    expect(set.code, set.stderr).toBe(ExitCode.ok);

    const shown = async () => {
      const [admin, person] = await Promise.all([
        runCli(["admin", "photo-storage", "get", "--user-id", userId, "--json"], owner),
        runCli(["photos", "vault", "storage", "--json"], home),
      ]);

      return [admin, person].map(({ stdout }) => Room(stdout));
    };

    const limited = { usedBytes: 0, limitBytes: 50_000_000_000 };

    expect(await shown()).toEqual([limited, limited]);
    expect((await runCli([...limit, "1"], home)).code).toBe(ExitCode.forbidden);
    expect((await runCli([...limit, "-1"], owner)).code).toBe(ExitCode.usage);

    const lifted = await runCli(
      ["admin", "photo-storage", "set-limit", "--json", JSON.stringify({ userId, bytes: null })],
      owner,
    );

    expect(lifted.code, lifted.stderr).toBe(ExitCode.ok);
    expect(await shown()).toEqual([
      { usedBytes: 0, limitBytes: null },
      { usedBytes: 0, limitBytes: null },
    ]);
  });

  it("shows a Live Photo as one photo with its clip, by command and by tool", async () => {
    const username = `live-${id}`;

    const created = await runCli(["admin", "users", "create", username], {
      ...owner,
      LAR_ARG_PASSWORD: PASSWORD,
    });

    const { userId } = Created(created.stdout);
    const home = await install();

    expect((await login(home, username)).code).toBe(ExitCode.ok);

    const place = Answered(Schema.String)(
      await runInternal("photos/probe:vault", { ownerId: userId }),
    ).value;

    const [photoId, clipId] = Answered(Schema.Array(Schema.String))(
      await runInternal("photos/probe:add", {
        place,
        photos: [
          { name: "IMG_1.HEIC", takenAt: 2000, liveId: id },
          { name: "IMG_1.MOV", takenAt: 1000, liveId: id, kind: "video" },
        ],
      }),
    ).value;

    if (photoId === undefined || clipId === undefined) throw new Error("no photo");

    const shown = async (...args: ReadonlyArray<string>) => {
      const answer = await runCli(["photos", ...args, "--json"], home);

      expect(answer.code, answer.stderr).toBe(ExitCode.ok);

      return Schema.decodeSync(Schema.fromJsonString(Schema.Unknown))(answer.stdout);
    };

    const live = { id: photoId, kind: "image", live: true };

    const whole = {
      ...live,
      clip: {
        id: clipId,
        version: "seeded",
        durationMs: 3000,
        name: "IMG_1.MOV",
        bytes: 1000,
      },
    };

    // What opens the clip's file at the address of any photo's.
    const sealed = Schema.decodeUnknownSync(
      Schema.Struct({
        clip: Schema.Struct({
          seals: Schema.Struct({ play: Schema.NonEmptyString, original: Schema.NonEmptyString }),
        }),
      }),
    );

    expect(await shown("timeline", "page")).toMatchObject({ page: [live] });
    expect(await shown("timeline", "months")).toEqual([{ month: "1970-01", count: 1 }]);

    const byCommand = await shown("assets", "get", "--photo-id", photoId);

    expect(byCommand).toMatchObject(whole);
    expect(() => sealed(byCommand)).not.toThrow();

    const client = await connectMcp(home);

    try {
      const page = await client.callTool({
        name: "photos_timeline_page",
        arguments: { paginationOpts: { numItems: 10, cursor: null } },
      });

      const got = await client.callTool({ name: "photos_assets_get", arguments: { photoId } });

      expect(answerOf(page).json).toMatchObject({ page: [live] });
      expect(answerOf(got).json).toMatchObject(whole);
      expect(() => sealed(answerOf(got).json)).not.toThrow();
    } finally {
      await client.close();
    }

    const refused = await runCli(
      ["photos", "assets", "trash", "--json", JSON.stringify({ photoIds: [clipId] })],
      home,
    );

    expect(errorCode(refused.stderr)).toBe("not_found");
  });

  it("refuses lar admin to a member with a JSON error", async () => {
    const member = `member-${id}`;

    const created = await runCli(["admin", "users", "create", member], {
      ...owner,
      LAR_ARG_PASSWORD: PASSWORD,
    });

    expect(created.code, created.stderr).toBe(ExitCode.ok);

    const home = await install();

    expect((await login(home, member)).code).toBe(ExitCode.ok);

    const refused = await runCli(["admin", "users", "list"], home);

    expect(refused.code).toBe(ExitCode.forbidden);
    expect(errorCode(refused.stderr)).toBe("forbidden");
  });

  it("makes an album, shares it, and deletes it, as its owner and the person it is shared with", async () => {
    const people = await Promise.all(
      ["ana", "ben"].map(async (name) => {
        const username = `${name}-${id}`;

        const created = await runCli(["admin", "users", "create", username], {
          ...owner,
          LAR_ARG_PASSWORD: PASSWORD,
        });

        expect(created.code, created.stderr).toBe(ExitCode.ok);

        const home = await install();

        expect((await login(home, username)).code).toBe(ExitCode.ok);

        const session = await runCli(["auth", "sessions", "current"], home);
        const { userId } = parse(Schema.Struct({ userId: Schema.String }))(session.stdout);

        const place = Answered(Schema.String)(
          await runInternal("photos/probe:vault", { ownerId: userId }),
        ).value;

        const photos = Answered(Schema.Array(Schema.String))(
          await runInternal("photos/probe:add", {
            place,
            photos: [1, 2, 3].map((n) => ({ name: `${name}-${n}.jpg`, takenAt: n * 1000 })),
          }),
        ).value;

        return { home, userId, photos };
      }),
    );

    const [ana, ben] = people;

    if (ana === undefined || ben === undefined) throw new Error("no people");

    const albums = (who: typeof ana, command: string, ...args: ReadonlyArray<string>) =>
      runCli(["photos", "albums", command, ...args], who.home);

    const answer = async (...call: Parameters<typeof albums>): Promise<string> => {
      const run = await albums(...call);

      expect(run.code, run.stderr).toBe(ExitCode.ok);

      return run.stdout;
    };

    const { albumId } = parse(Schema.Struct({ albumId: Schema.String }))(
      await answer(ana, "create", "--name", "Lisbon"),
    );

    const on = ["--album-id", albumId] as const;

    const add = (who: typeof ana, photoIds: ReadonlyArray<string>) =>
      answer(who, "add-photos", ...on, "--photo-ids", photoIds.join(","));

    const Changed = parse(Schema.Array(Schema.String));

    const Page = parse(
      Schema.Struct({
        page: Schema.Array(Schema.Struct({ id: Schema.String })),
        isDone: Schema.Boolean,
        continueCursor: Schema.String,
      }),
    );

    const Album = parse(
      Schema.Struct({
        access: Schema.String,
        visibility: Schema.String,
        sharedWithPeople: Schema.Boolean,
        count: Schema.NullOr(Schema.Finite),
      }),
    );

    const principal = JSON.stringify({ kind: "user", userId: ben.userId, role: "collaborator" });

    expect(Changed(await add(ana, ana.photos)).toSorted()).toEqual(ana.photos.toSorted());
    expect(errorCode((await albums(ben, "get", ...on)).stderr)).toBe("not_found");
    await answer(ana, "share", ...on, "--principal", principal);

    const first = Page(await answer(ben, "items", ...on, "--limit", "2"));

    const second = Page(
      await answer(ben, "items", ...on, "--limit", "2", "--cursor", first.continueCursor),
    );

    expect([first.isDone, second.isDone]).toEqual([false, true]);
    expect([...first.page, ...second.page].map((photo) => photo.id)).toEqual(ana.photos);

    expect(Changed(await add(ben, ben.photos.slice(0, 1)))).toEqual(ben.photos.slice(0, 1));

    const taken = await answer(
      ben,
      "remove-photos",
      ...on,
      "--photo-ids",
      ana.photos.slice(1).join(","),
    );

    expect(Changed(taken)).toEqual(ana.photos.slice(1));
    expect(Album(await answer(ana, "get", ...on))).toEqual({
      access: "owner",
      visibility: "private",
      sharedWithPeople: true,
      count: 2,
    });

    expect((await albums(ben, "remove", ...on)).code).toBe(ExitCode.forbidden);
    await answer(ana, "remove", ...on);

    const gone = await albums(ben, "items", ...on);

    expect(errorCode(gone.stderr)).toBe("not_found");
    expect(gone.stderr).toContain("No such photo album");
  }, 60_000);

  it("empties a person's trash once they confirm it, or what they saw in it, and for no API key", async () => {
    const username = `tess-${id}`;

    const created = await runCli(["admin", "users", "create", username], {
      ...owner,
      LAR_ARG_PASSWORD: PASSWORD,
    });

    expect(created.code, created.stderr).toBe(ExitCode.ok);

    const home = await install();

    expect((await login(home, username)).code).toBe(ExitCode.ok);

    const session = await runCli(["auth", "sessions", "current"], home);
    const { userId } = parse(Schema.Struct({ userId: Schema.String }))(session.stdout);

    const place = Answered(Schema.String)(
      await runInternal("photos/probe:vault", { ownerId: userId }),
    ).value;

    const [kept = "", ...trashed] = Answered(Schema.Array(Schema.String))(
      await runInternal("photos/probe:add", {
        place,
        photos: [1, 2, 3].map((n) => ({ name: `tess-${n}.jpg`, takenAt: n * 1000 })),
      }),
    ).value;

    const photos = async (...args: ReadonlyArray<string>): Promise<string> => {
      const run = await runCli(["photos", ...args], home);

      expect(run.code, run.stderr).toBe(ExitCode.ok);

      return run.stdout;
    };

    const Months = parse(
      Schema.Array(Schema.Struct({ month: Schema.String, count: Schema.Finite })),
    );

    const Page = parse(
      Schema.Struct({
        page: Schema.Array(
          Schema.Struct({ id: Schema.String, goesAt: Schema.NullOr(Schema.Finite) }),
        ),
      }),
    );

    const inTrash = async () => Page(await photos("timeline", "page", "--shelf", "trash")).page;

    await photos("assets", "trash", "--photo-ids", trashed.join(","));

    const clock = Answered(
      Schema.Struct({ notedAt: Schema.Finite, lived: Schema.Finite, from: Schema.Finite }),
    )(await runInternal("photos/probe:trashState", {})).value;

    /** 30 days after the photo was put there, by the server's clock. */
    const goesAtOf = async (photoId: string): Promise<number> => {
      const trashedAt = Answered(Schema.Finite)(
        await runInternal("photos/probe:trashedAt", { photoId }),
      ).value;

      return clock.notedAt - clock.lived + Math.max(trashedAt, clock.from) + 2_592_000_000;
    };

    // A list that names no shelf is the timeline's.
    expect(Months(await photos("timeline", "months"))).toEqual([{ month: "1970-01", count: 1 }]);
    expect(Page(await photos("timeline", "page")).page).toEqual([{ id: kept, goesAt: null }]);

    const listed = await inTrash();

    expect(listed.map((photo) => photo.id).toSorted()).toEqual(trashed.toSorted());
    expect(listed.map(({ goesAt }) => goesAt)).toEqual(
      await Promise.all(listed.map(async (photo) => goesAtOf(photo.id))),
    );

    const unsure = await runCli(["photos", "trash", "empty"], home);

    expect(unsure.code).toBe(ExitCode.usage);
    expect(unsure.stderr).toContain("--confirm");

    const no = await runCli(["photos", "trash", "empty", "--no-confirm"], home);

    expect(errorCode(no.stderr)).toBe("invalid_args");

    const issued = await runCli(
      ["auth", "api-keys", "create", "--name", username, "--scopes", "photos:edit"],
      home,
    );

    const { key } = parse(Schema.Struct({ key: Schema.String }))(issued.stdout);
    const agent = await install();
    const signedIn = await runCli(["auth", "login", "--server", url, "--api-key"], agent, key);

    expect(signedIn.code, signedIn.stderr).toBe(ExitCode.ok);

    const refused = await runCli(["photos", "trash", "empty", "--confirm"], agent);

    expect(refused.code).toBe(ExitCode.forbidden);
    expect(errorCode(refused.stderr)).toBe("forbidden");
    expect(await inTrash()).toHaveLength(2);

    const Emptied = parse(Schema.Struct({ photos: Schema.Finite }));

    const look = parse(Schema.Struct({ photos: Schema.Finite, asOf: Schema.Finite }))(
      await photos("trash", "get"),
    );

    expect(look.photos).toBe(2);
    await photos("assets", "trash", "--photo-ids", kept);

    // What was looked at goes, and what was put there since only once it is asked for.
    expect(
      Emptied(await photos("trash", "empty", "--confirm", "--as-of", String(look.asOf))),
    ).toEqual({ photos: 2 });
    await expect
      .poll(async () => (await inTrash()).map((photo) => photo.id), {
        timeout: 30_000,
        interval: 250,
      })
      .toEqual([kept]);
    expect(Emptied(await photos("trash", "empty", "--confirm"))).toEqual({ photos: 1 });
    await expect.poll(inTrash, { timeout: 30_000, interval: 250 }).toEqual([]);
  }, 60_000);

  it("sets a new password from the host, which ends the old sessions", async () => {
    const person = `lucia-${id}`;

    await runCli(["admin", "users", "create", person], {
      ...owner,
      LAR_ARG_PASSWORD: PASSWORD,
    });

    const home = await install();

    expect((await login(home, person)).code).toBe(ExitCode.ok);

    const reset = await runCli(
      ["admin", "reset-password", person, "--env-file", envFile],
      await install(),
      "lucia-new-password",
    );

    expect(reset.code, reset.stderr).toBe(ExitCode.ok);
    expect(Reset(reset.stdout).username).toBe(person);

    const ended = await runCli(["auth", "sessions", "current"], home);

    expect(ended.code).toBe(ExitCode.unauthenticated);
    expect(errorCode(ended.stderr)).toBe("not_logged_in");
    expect(ended.stderr).toContain("lar auth login");
    expect((await login(home, person)).code).toBe(ExitCode.unauthenticated);

    const again = await login(home, person, "lucia-new-password");

    expect(again.code, again.stderr).toBe(ExitCode.ok);
    expect(SignedIn(again.stdout).session.username).toBe(person);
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

  it("enrolls a new device without a device code, and finds it again by its code", async () => {
    const home = await install();

    expect((await login(home, ownerName)).code).toBe(ExitCode.ok);

    const created = await runCli(["auth", "registry", "enroll", "--name", "laptop"], home);

    expect(created.code, created.stderr).toBe(ExitCode.ok);
    const first = Enrolled(created.stdout);

    const again = await runCli(["auth", "registry", "enroll", "--name", "laptop"], {
      ...home,
      LAR_ARG_DEVICE: first.device,
    });

    expect(again.code, again.stderr).toBe(ExitCode.ok);
    expect(Enrolled(again.stdout).deviceId).toBe(first.deviceId);
  });

  it("signs out, and signing out again changes nothing", async () => {
    const home = await install();

    expect((await login(home, ownerName)).code).toBe(ExitCode.ok);
    expect((await runCli(["auth", "logout"], home)).code).toBe(ExitCode.ok);
    expect((await runCli(["auth", "logout"], home)).code).toBe(ExitCode.ok);

    const after = await runCli(["auth", "sessions", "current"], home);

    expect(errorCode(after.stderr)).toBe("not_logged_in");
  });
});
