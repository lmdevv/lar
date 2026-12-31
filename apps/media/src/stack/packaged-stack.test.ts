import { randomBytes } from "node:crypto";

import { BackupId } from "@lar-media/contracts/ids";
import {
  type ClientCapabilities,
  HealthResponse,
  MEDIA_ROUTES,
  NegotiateRequest,
  NegotiateResponse,
} from "@lar-media/contracts/media-playback";
import {
  PHOTO_UPLOADS_PATH,
  PhotoFile,
  UploadStart,
  photoUploadPath,
} from "@lar-media/contracts/photo-uploads";
import { Bytes, EpochMillis } from "@lar-media/contracts/units";
import { Platform, TokenStorage } from "@lar-media/sdk/effect";
import { createMediaServer } from "@lar-media/sdk/promise";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Context, Effect, Exit, Layer, Option, Predicate, Redacted, Schema, Scope } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { beginRequest, draftHeaders } from "../photos/testing/upload-client.ts";
import { runCommand, waitForBody } from "../testing/stack-processes.ts";

const enabled = process.env["LAR_PACKAGED_STACK"] === "1";

const convexUrl = process.env["LAR_PACKAGED_CONVEX_URL"] ?? "";

const mediaUrl = process.env["LAR_PACKAGED_SERVER_URL"] ?? "";

/** The install's guest address, `LAR_GUEST_URL`, or empty for an install without one. */
const guestUrl = process.env["LAR_PACKAGED_GUEST_URL"] ?? "";

const libraryDir = process.env["LAR_PACKAGED_LIBRARY"] ?? "/media/library";

const restartCommand = (process.env["LAR_PACKAGED_RESTART"] ?? "").split(" ").filter(Boolean);

/** How the install under test was made: the image by default, `nixos` for the NixOS module. */
const install = process.env["LAR_PACKAGED_INSTALL"] ?? "docker";

/** The owner the install is set up with; scripts/stack-e2e.sh signs its CLI in as them. */
const OWNER = process.env["LAR_PACKAGED_OWNER"] ?? "owner";

const PASSWORD = process.env["LAR_PACKAGED_PASSWORD"] ?? "stack-test-password";

const browser: ClientCapabilities = {
  containers: ["mp4"],
  videoCodecs: [{ codec: "h264", maxBitDepth: 8 }],
  audioCodecs: [{ codec: "aac" }],
  maxWidth: 1920,
  maxHeight: 1080,
  hls: false,
  mse: true,
};

const smallScreen: ClientCapabilities = {
  containers: browser.containers,
  videoCodecs: browser.videoCodecs,
  audioCodecs: browser.audioCodecs,
  maxWidth: 160,
  maxHeight: 90,
  hls: browser.hls,
  mse: browser.mse,
};

let scope: Scope.Closeable;

let owner: Platform.Interface;

let libraryId: Option.Option<Platform.Id<"libraries">> = Option.none();

let movieId: Option.Option<Platform.Id<"titles">> = Option.none();

const library = (): Platform.Id<"libraries"> =>
  Option.getOrThrowWith(libraryId, () => new Error("The library was not created"));

const movie = (): Platform.Id<"titles"> =>
  Option.getOrThrowWith(movieId, () => new Error("The scan found no Big Buck Fixture"));

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

const decodeHealth = Schema.decodeUnknownOption(Schema.fromJsonString(HealthResponse));

const encodeNegotiate = Schema.encodeSync(Schema.toCodecJson(NegotiateRequest));

const decodeNegotiated = Schema.decodeUnknownSync(Schema.toCodecJson(NegotiateResponse));

const encodeFile = Schema.encodeSync(Schema.toCodecJson(PhotoFile));

const decodeUploadStart = Schema.decodeUnknownSync(Schema.toCodecJson(UploadStart));

const decodeStreamNotFound = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.TaggedStruct("StreamNotFound", {})),
);

const connected = () =>
  waitForBody(
    `${mediaUrl}${MEDIA_ROUTES.health}`,
    (text) =>
      decodeHealth(text).pipe(
        Option.filter((health) => health.backend === "connected"),
        Option.getOrUndefined,
      ),
    120_000,
  );

/** A script name the movies client's bundles name, as `./x.js` or `assets/x.js`. */
const SCRIPT_REFERENCE = /(?:\.\/|assets\/)([\w.-]+\.js)/gu;

/**
 * The movies client's entry script `entry` and every script it reaches, joined: the bundler moves
 * shared modules, such as the client's settings, into chunks the entry imports.
 */
const moviesScripts = async (entry: string): Promise<string> => {
  const seen = new Set<string>();

  const visit = async (name: string): Promise<string> => {
    if (seen.has(name)) return "";

    seen.add(name);

    const text = await (await fetch(`${mediaUrl}/movies/assets/${name}`)).text();

    const reached = await Promise.all(
      [...text.matchAll(SCRIPT_REFERENCE)].flatMap(([, reference]) =>
        reference === undefined ? [] : [visit(reference)],
      ),
    );

    return [text, ...reached].join("\n");
  };

  return visit(entry);
};

const eventually = <A>(
  what: string,
  check: () => Promise<Option.Option<A>>,
  timeoutMs: number,
): Promise<A> => {
  const deadline = Date.now() + timeoutMs;

  const attempt = async (): Promise<A> => {
    const found = await check();

    if (Option.isSome(found)) return found.value;

    if (Date.now() > deadline) throw new Error(`Timed out after ${String(timeoutMs)} ms: ${what}`);

    await new Promise((resolve) => setTimeout(resolve, 500));

    return attempt();
  };

  return attempt();
};

/** A raw MCP `tools/list` POST to `url`, with `key` as its bearer and `headers` on top. */
const raw = (url: string, key: string | undefined, headers: Record<string, string> = {}) => {
  const sent = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...headers,
  };

  return fetch(url, {
    method: "POST",
    headers: key === undefined ? sent : { ...sent, authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
};

/** What a response answers, to compare one answer with another. */
const answerOf = async (response: Response) => ({
  status: response.status,
  type: response.headers.get("content-type"),
  challenge: response.headers.get("www-authenticate"),
  body: await response.text(),
});

/** An MCP client connected to `url`'s `/mcp` with `key` as its bearer. */
const mcpClient = async (url: string, key: string) => {
  const client = new Client({ name: "lar-packaged-test", version: "1.0.0" });

  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${key}` } },
    }),
  );

  return client;
};

const ToolText = Schema.Struct({
  content: Schema.Tuple([Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })]),
  isError: Schema.optionalKey(Schema.Boolean),
});

/** A tool's text answer, failing the test when the tool answers an error. */
const callText = async (
  client: Client,
  name: string,
  args: { readonly [key: string]: Schema.Json },
) => {
  const { content, isError } = Schema.decodeUnknownSync(ToolText)(
    await client.callTool({ name, arguments: args }),
  );

  expect(isError, content[0].text).not.toBe(true);

  return content[0].text;
};

const signIn = (credentials: Platform.Credentials): Promise<Platform.Interface> =>
  run(
    Effect.gen(function* () {
      const context = yield* Layer.buildWithScope(
        Platform.layer({
          url: convexUrl,
          connection: "http",
          storage: TokenStorage.layerMemory,
          signIn: Platform.SignInRoute.Boundary({ url: Platform.signInUrlBeside(convexUrl) }),
        }),
        scope,
      );

      const platform = Context.get(context, Platform.Platform);

      yield* platform.session.signIn(credentials);

      return platform;
    }),
  );

const password = () =>
  Platform.Credentials.Password({ username: OWNER, password: Redacted.make(PASSWORD) });

const mediaServer = (platform: Platform.Interface) =>
  createMediaServer({
    url: mediaUrl,
    accessToken: () =>
      run(
        platform.session.accessToken.pipe(
          Effect.map(Option.match({ onNone: () => null, onSome: Redacted.value })),
        ),
      ),
  });

const scanned = (platform: Platform.Interface, id: Platform.Id<"libraries">) =>
  eventually(
    "the library's scan ends",
    async () => {
      const status = (await run(platform.core.libraries.get({ libraryId: id }))).scan?.status;

      return status === "succeeded" || status === "failed" ? Option.some(status) : Option.none();
    },
    120_000,
  );

const play = async (capabilities: ClientCapabilities) => {
  const started = await run(owner.movies.play.start({ titleId: movie() }));

  const response = await fetch(`${mediaUrl}${MEDIA_ROUTES.negotiate}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(
      encodeNegotiate({ token: Redacted.make(started.ticket), capabilities, startSeconds: 0 }),
    ),
  });

  const body: unknown = await response.json();

  expect(response.status, JSON.stringify(body)).toBe(200);

  return decodeNegotiated(body);
};

const backups = (platform: Platform.Interface) =>
  run(platform.core.server.backups.list({ paginationOpts: { numItems: 50, cursor: null } })).then(
    (page) => page.page,
  );

describe.skipIf(!enabled)("the packaged install", { timeout: 180_000 }, () => {
  beforeAll(async () => {
    scope = await run(Scope.make());
    await connected();

    const info = await run(
      Effect.gen(function* () {
        const context = yield* Layer.buildWithScope(
          Platform.layer({
            url: convexUrl,
            connection: "http",
            storage: TokenStorage.layerMemory,
            signIn: Platform.SignInRoute.Boundary({ url: Platform.signInUrlBeside(convexUrl) }),
          }),
          scope,
        );

        return yield* Context.get(context, Platform.Platform).core.server.info();
      }),
    );

    owner = await signIn(
      info.hasOwner
        ? password()
        : Platform.Credentials.Setup({ username: OWNER, password: Redacted.make(PASSWORD) }),
    );
  }, 180_000);

  afterAll(async () => {
    await run(Scope.close(scope, Exit.void));
  });

  it("signs the owner in on the core at /convex", async () => {
    const session = await run(owner.core.auth.sessions.current());

    expect(session.username).toBe(OWNER);
    expect(session.role).toBe("owner");
  });

  it("serves an API key's tools at /mcp through the proxy, and not through Funnel while agents from the internet are off", async () => {
    const { key, keyId } = await run(
      owner.core.auth.apiKeys.create({ name: "packaged agent", scopes: ["music:read"] }),
    );

    const client = new Client({ name: "lar-packaged-test", version: "1.0.0" });

    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${mediaUrl}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${key}` } },
      }),
    );

    const tools = (await client.listTools()).tools.map((tool) => tool.name);

    expect(tools).toContain("music_playlists_list");
    expect(tools.filter((tool) => !/^(music|core)_/u.test(tool)).toSorted()).toEqual([
      "media_radioDirectory_artwork",
      "media_radioDirectory_facets",
      "media_radioDirectory_resolve",
      "media_radioDirectory_search",
    ]);

    const listed = await client.callTool({
      name: "music_playlists_list",
      arguments: { paginationOpts: { numItems: 5, cursor: null } },
    });

    expect(listed.isError).not.toBe(true);
    await client.close();

    const throughFunnel = await fetch(`${mediaUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "tailscale-funnel-request": "?1",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });

    expect(throughFunnel.status).toBe(404);

    await run(owner.core.auth.apiKeys.revoke({ keyId }));
  });

  it.skipIf(guestUrl === "")(
    "serves /mcp at the guest address only while an admin lets agents in, and only to keys switched to it",
    async () => {
      const keyRow = async (keyId: string) =>
        (
          await run(
            owner.core.auth.apiKeys.list({ paginationOpts: { numItems: 200, cursor: null } }),
          )
        ).page.find((row) => row.keyId === keyId);

      const keySessions = async (name: string) =>
        (
          await run(
            owner.core.auth.sessions.list({ paginationOpts: { numItems: 200, cursor: null } }),
          )
        ).page.filter((session) => session.kind === "apiKey" && session.name === name).length;

      const doorAnswers = (status: number) =>
        eventually(
          `the guest address's /mcp answers ${String(status)}`,
          async () =>
            (await raw(`${guestUrl}/mcp`, undefined)).status === status
              ? Option.some(status)
              : Option.none(),
          60_000,
        );

      const shut = await answerOf(await raw(`${guestUrl}/no-such-path`, undefined));

      expect(shut.status).toBe(404);

      const internet = await run(
        owner.core.auth.apiKeys.create({
          name: "packaged internet agent",
          scopes: ["music:read", "music:edit"],
        }),
      );

      const plain = await run(
        owner.core.auth.apiKeys.create({ name: "packaged plain agent", scopes: ["music:read"] }),
      );

      const admin = await run(
        owner.core.auth.apiKeys.create({ name: "packaged admin agent", scopes: ["admin"] }),
      );

      const switchOn = (keyId: typeof internet.keyId) =>
        run(owner.core.auth.apiKeys.setInternet({ keyId, internet: true }));

      // Off, which every install starts as: /mcp is a path the guest address does not serve, and
      // no key can be switched to it.
      expect(await answerOf(await raw(`${guestUrl}/mcp`, internet.key))).toEqual(shut);

      const refused = await run(
        owner.core.auth.apiKeys
          .setInternet({ keyId: internet.keyId, internet: true })
          .pipe(Effect.flip),
      );

      expect(Predicate.isTagged(refused, "Conflict")).toBe(true);

      await run(owner.core.server.agents.configure({ internet: true }));

      try {
        await switchOn(internet.keyId);
        await switchOn(admin.keyId);
        await doorAnswers(401);

        const variants = ["/mcp/", "//mcp", "/MCP", "/movies/mcp", "/api/mcp", "/mcp/x"];

        const answers = await Promise.all(
          variants.map(async (path) => [
            path,
            await answerOf(await raw(`${guestUrl}${path}`, internet.key)),
          ]),
        );

        expect(answers).toEqual(variants.map((path) => [path, shut]));

        // A key switched to the internet: a read, an add, and a delete.
        const agent = await mcpClient(guestUrl, internet.key);
        const name = `guest-${crypto.randomUUID()}`;
        const created = await callText(agent, "music_playlists_create", { name });

        const { playlistId } = Schema.decodeSync(
          Schema.fromJsonString(Schema.Struct({ playlistId: Schema.String })),
        )(created);

        expect(
          await callText(agent, "music_playlists_list", {
            paginationOpts: { numItems: 50, cursor: null },
          }),
        ).toContain(name);
        await callText(agent, "music_playlists_remove", { playlistId });

        // A key without the switch: the 401 a made-up key gets, no session, no last use.
        const madeUp = await answerOf(
          await raw(`${guestUrl}/mcp`, `mk_${"made".repeat(2)}.${"up".repeat(12)}`),
        );

        expect(madeUp.status).toBe(401);
        expect(await answerOf(await raw(`${guestUrl}/mcp`, plain.key))).toEqual(madeUp);
        expect(await keySessions("packaged plain agent")).toBe(0);
        expect((await keyRow(plain.keyId))?.lastUsedAt).toBeNull();

        // Headers naming another host or client change nothing on the guest side.
        const forged = await raw(`${guestUrl}/mcp`, plain.key, {
          "x-forwarded-host": new URL(mediaUrl).host,
          forwarded: `host=${new URL(mediaUrl).host}`,
          "x-forwarded-for": "127.0.0.1",
          "tailscale-user-login": OWNER,
        });

        expect(await answerOf(forged)).toEqual(madeUp);

        // The household's entry for that key serves the household alone.
        const atHome = await mcpClient(mediaUrl, plain.key);

        await callText(atHome, "music_playlists_list", {
          paginationOpts: { numItems: 1, cursor: null },
        });
        expect(await answerOf(await raw(`${guestUrl}/mcp`, plain.key))).toEqual(madeUp);

        // Switched off, the key's next request from the internet is refused; at home it carries on.
        const internetAtHome = await mcpClient(mediaUrl, internet.key);

        await run(owner.core.auth.apiKeys.setInternet({ keyId: internet.keyId, internet: false }));
        await expect(agent.listTools()).rejects.toMatchObject({ code: 401 });
        await callText(internetAtHome, "music_playlists_list", {
          paginationOpts: { numItems: 1, cursor: null },
        });

        // An admin key from the internet lists no restore and no import, and cannot call them;
        // at home it has both.
        const homeOnly = [
          "media_backups_restore",
          "media_imports_connect",
          "media_imports_preview",
          "media_imports_start",
        ];

        const adminAway = await mcpClient(guestUrl, admin.key);
        const adminHome = await mcpClient(mediaUrl, admin.key);
        const listedAway = (await adminAway.listTools()).tools.map((tool) => tool.name);
        const listedHome = (await adminHome.listTools()).tools.map((tool) => tool.name);

        expect(listedHome).toEqual(expect.arrayContaining(homeOnly));
        expect(listedAway.filter((tool) => homeOnly.includes(tool))).toEqual([]);
        expect(listedAway).toContain("media_diagnostics_logs");

        await expect(
          adminAway.callTool({ name: "media_backups_restore", arguments: { backupId: "none" } }),
        ).rejects.toMatchObject({ code: -32602 });

        // Turning the setting off ends every key's switch; on again, the key stays off until its
        // owner switches it again.
        await run(owner.core.server.agents.configure({ internet: false }));
        await doorAnswers(404);
        await run(owner.core.server.agents.configure({ internet: true }));
        await doorAnswers(401);
        expect((await keyRow(admin.keyId))?.internet).toBe(false);
        await expect(adminAway.listTools()).rejects.toMatchObject({ code: 401 });
        await switchOn(admin.keyId);

        const adminAgain = await mcpClient(guestUrl, admin.key);

        expect((await adminAgain.listTools()).tools.length).toBe(listedAway.length);

        await Promise.all(
          [agent, atHome, internetAtHome, adminAway, adminHome, adminAgain].map((client) =>
            client.close(),
          ),
        );
      } finally {
        await run(owner.core.server.agents.configure({ internet: false }));
        await Promise.all(
          [internet, plain, admin].map(({ keyId }) =>
            run(owner.core.auth.apiKeys.revoke({ keyId })),
          ),
        );
      }

      await doorAnswers(404);
      expect(await answerOf(await raw(`${guestUrl}/mcp`, undefined))).toEqual(shut);
    },
  );

  it("records how it was installed, and that its settings turn the update check off", async () => {
    const updates = await eventually(
      "the media server records its update check",
      async () => {
        const status = await run(owner.core.server.updates.status());

        return Option.fromNullishOr(status.server === null ? null : status);
      },
      60_000,
    );

    expect(updates).toEqual({
      enabled: true,
      server: { allowed: false, install, available: null, checkedAt: null },
    });
  });

  it("serves the movies client, which reaches the core on the address that serves it", async () => {
    const index = await fetch(`${mediaUrl}/movies/`);
    const html = await index.text();

    expect(index.status).toBe(200);
    const script = /src="\/movies\/assets\/(index-[^"]+\.js)"/u.exec(html)?.[1] ?? "";
    const bundle = await moviesScripts(script);

    expect(script).not.toBe("");
    expect(bundle).toContain("/convex");
    expect(bundle).not.toContain(convexUrl);
  });

  it("answers a web chunk it doesn't have with 404, and marks only a chunk it has immutable", async () => {
    const page = await fetch(`${mediaUrl}/admin`);
    const html = await page.text();
    const script = /src="(\/assets\/index-[^"]+\.js)"/u.exec(html)?.[1] ?? "";
    const found = await fetch(`${mediaUrl}${script}`);

    expect([page.status, page.headers.get("cache-control")]).toEqual([200, "no-cache"]);
    expect(html).toContain("<title>Lar</title>");
    expect(script).not.toBe("");
    expect([found.status, found.headers.get("cache-control")]).toEqual([
      200,
      "public, max-age=31536000, immutable",
    ]);

    const missing = await Promise.all(
      ["/assets/missing.js", "/music/assets/missing.js", "/movies/assets/missing.js"].map(
        async (path) => {
          const response = await fetch(`${mediaUrl}${path}`);

          return [path, response.status, response.headers.get("cache-control")];
        },
      ),
    );

    expect(missing).toEqual([
      ["/assets/missing.js", 404, "no-store"],
      ["/music/assets/missing.js", 404, "no-store"],
      ["/movies/assets/missing.js", 404, "no-store"],
    ]);
  });

  it("scans a read-only library the owner adds into the core", async () => {
    const created = await run(
      owner.core.libraries.create({
        name: "Movies",
        kind: "movies",
        folders: [`${libraryDir}/movies`],
      }),
    );

    libraryId = Option.some(created.libraryId);
    expect(await scanned(owner, created.libraryId)).toBe("succeeded");

    const found = await run(owner.movies.titles.search({ query: "Big Buck Fixture", limit: 5 }));

    movieId = Option.fromNullishOr(found.find((title) => title.name === "Big Buck Fixture")?.id);
    expect(Option.isSome(movieId)).toBe(true);
  });

  it("plays a ticket from movies.play.start directly with byte ranges and through HLS", async () => {
    const direct = await play(browser);

    expect(direct.mode).toBe("direct");
    expect(direct.url).toContain("ticket=");

    const range = await fetch(direct.url, { headers: { range: "bytes=0-1023" } });

    expect(range.status).toBe(206);
    expect((await range.arrayBuffer()).byteLength).toBe(1024);

    const hls = await play(smallScreen);
    const playlist = await fetch(hls.url);

    expect(playlist.status).toBe(200);
    expect(await playlist.text()).toContain("#EXTM3U");
  });

  it("takes a photo's file in one request that is cut and resumed, through the proxy", async () => {
    const MIB = 1024 * 1024;
    const bytes = randomBytes(24 * MIB);

    const authorization = `Bearer ${Option.match(await run(owner.session.accessToken), {
      onNone: () => "none",
      onSome: Redacted.value,
    })}`;

    const started = await fetch(`${mediaUrl}${PHOTO_UPLOADS_PATH}`, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify(
        encodeFile(
          PhotoFile.make({
            name: "packaged.mp4",
            bytes: Bytes.make(bytes.length),
            modifiedAt: EpochMillis.make(Date.now()),
          }),
        ),
      ),
    });

    const start = decodeUploadStart(await started.json());

    if (start.kind !== "send") throw new Error("The vault has random bytes already");

    const path = photoUploadPath(start.uploadId);
    const url = `${mediaUrl}${path}`;

    const cut = beginRequest("PATCH", url, { authorization, ...draftHeaders(bytes.length) });

    cut.to.write(bytes.subarray(0, 12 * MIB));
    await eventually(
      "the proxy to pass the 104 on",
      async () => Option.fromNullishOr(cut.told[0]),
      10_000,
    );
    expect(cut.told).toMatchObject([{ status: 104, headers: { location: path } }]);

    // Asked while the first request still sends, as after a connection only one side knows is gone.
    const asking = beginRequest("HEAD", url, {
      authorization,
      "upload-draft-interop-version": "6",
    });

    asking.to.end();

    const asked = await asking.answer;
    const offset = Number(asked?.headers["upload-offset"]);

    expect(asked).toMatchObject({ status: 204, headers: { "upload-complete": "?0" } });
    expect(offset).toBeGreaterThan(0);
    expect(offset).toBeLessThanOrEqual(12 * MIB);
    cut.to.destroy();

    // The client reads a refusal while it still has most of a body to send.
    const long = beginRequest("PATCH", url, {
      authorization,
      ...draftHeaders(bytes.length, { offset: offset + 1 }),
    });

    long.to.write(bytes.subarray(0, MIB));
    expect(await long.answer).toMatchObject({ status: 409, body: { code: "conflict", offset } });
    expect(long.told).toEqual([]);
    long.to.destroy();

    const rest = beginRequest("PATCH", url, {
      authorization,
      ...draftHeaders(bytes.length - offset, { offset }),
    });

    rest.to.end(bytes.subarray(offset));
    expect(await rest.answer).toMatchObject({
      status: 200,
      headers: { "upload-complete": "?1" },
      body: { kind: "done", had: false },
    });
  });

  it("answers a typed error for a stream lost in a restart, then plays again", async () => {
    const hls = await play(smallScreen);

    expect((await fetch(hls.url)).status).toBe(200);
    runCommand(restartCommand);
    await connected();

    const lost = await fetch(hls.url);

    expect(lost.status).toBeGreaterThanOrEqual(400);
    expect(Option.isSome(decodeStreamNotFound(await lost.text()))).toBe(true);

    const again = await play(smallScreen);

    expect((await fetch(again.url)).status).toBe(200);
  });

  it("backs the core up and restores it through the media server", async () => {
    const before = new Set((await backups(owner)).map((archive) => archive.fileName));

    await run(owner.core.server.backups.run());

    const archive = await eventually(
      "the backup is listed",
      async () =>
        Option.fromNullishOr((await backups(owner)).find((found) => !before.has(found.fileName))),
      120_000,
    );

    await run(owner.core.libraries.remove({ libraryId: library() }));
    await mediaServer(owner).run("backups.restore", { backupId: BackupId.make(archive.id) });

    const restored = await eventually(
      "the restored core answers",
      async () => {
        const fresh = await signIn(password()).catch(() => null);

        return Option.fromNullishOr(fresh);
      },
      120_000,
    );

    const libraries = await run(
      restored.core.libraries.list({ paginationOpts: { numItems: 50, cursor: null } }),
    );

    expect(libraries.page.map((found) => found.libraryId)).toContain(library());
    owner = restored;
    await connected();
    expect((await play(browser)).mode).toBe("direct");
  });
});
