import { startOwnClientProxy } from "@lar-media/sdk/testing/own-client";
import { createPlatformPerson } from "@lar-media/sdk/testing/platform-people";
import type { OwnClientProxy } from "@lar-media/sdk/testing/own-client";
import { Schema } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ExitCode } from "../cli-errors";
import { answerOf, connectMcp, toolNames } from "../testing/mcp-client";
import { buildCli, makeTempDir, removeDir, runCli, runSdkScript } from "../testing/process";
import { findCoreStack } from "../testing/stack-env";

const core = findCoreStack();

const url = core?.url ?? "";

const id = Math.random().toString(36).slice(2, 8);

const homes: Array<string> = [];

let proxy: OwnClientProxy | undefined;

/** A config home of its own, signing in through the proxy that names each client. */
const install = async () => {
  const home = await makeTempDir("lar-mcp-stack-");

  homes.push(home);

  return { XDG_CONFIG_HOME: home, HOME: home, LAR_CORE_SIGN_IN_URL: proxy?.url ?? "" };
};

const Key = Schema.fromJsonString(Schema.Struct({ key: Schema.String }));

const Playlists = Schema.Struct({
  page: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
});

const Created = Schema.Struct({ playlistId: Schema.String });

const Sessions = Schema.fromJsonString(
  Schema.Struct({
    page: Schema.Array(Schema.Struct({ kind: Schema.String, name: Schema.NullOr(Schema.String) })),
  }),
);

const FIRST_PAGE = { paginationOpts: { numItems: 200, cursor: null } };

let adminHome: Readonly<Record<string, string>> = {};

describe.skipIf(core === undefined)("lar mcp against the core", () => {
  beforeAll(async () => {
    buildCli();
    proxy = await startOwnClientProxy(core?.signInUrl ?? "");
    adminHome = await install();

    if (core === undefined) return;

    const admin = await createPlatformPerson(core, "mcp-admin", "admin");

    const login = await runCli(
      ["auth", "login", "--server", url, "--username", admin.username],
      adminHome,
      admin.password,
    );

    expect(login.code, login.stderr).toBe(ExitCode.ok);
  }, 120_000);

  afterAll(async () => {
    await Promise.all(homes.map(removeDir));
    await proxy?.close();
  });

  it("groups movies by CLI, adds a show over MCP and verifies the order with the SDK", async () => {
    if (core === undefined) return;
    const current = await runCli(["auth", "sessions", "current"], adminHome);

    const { userId } = Schema.decodeSync(
      Schema.fromJsonString(Schema.Struct({ userId: Schema.String })),
    )(current.stdout);

    const names = ["First", "Second", "Series"];

    const response = await fetch(`${url}/api/function`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Convex ${core.adminKey}` },
      body: JSON.stringify({
        path: "movies/probe:seed",
        format: "json",
        args: {
          managerId: userId,
          libraries: [
            {
              name: "Weekend",
              titles: names.map((name, index) => ({ name, age: 0, episodes: index === 2 ? 1 : 0 })),
            },
          ],
        },
      }),
    });

    const seeded = Schema.decodeSync(
      Schema.fromJsonString(
        Schema.Struct({
          status: Schema.Literal("success"),
          value: Schema.Array(
            Schema.Struct({ titles: Schema.Array(Schema.Struct({ titleId: Schema.String })) }),
          ),
        }),
      ),
    )(await response.text());

    const ids = seeded.value.flatMap((library) => library.titles.map((title) => title.titleId));

    const create = (dryRun: boolean) =>
      runCli(
        [
          "call",
          "movies.collections.create",
          "--json",
          JSON.stringify({ name: "Weekend", titleIds: ids.slice(0, 2), dryRun }),
        ],
        adminHome,
      );

    const preview = await create(true);
    expect(preview.code, preview.stderr).toBe(ExitCode.ok);
    expect(Schema.decodeSync(Schema.fromJsonString(Schema.Json))(preview.stdout)).toMatchObject({
      collectionId: null,
      dryRun: true,
      titleIds: ids.slice(0, 2),
    });
    const created = await create(false);
    expect(created.code, created.stderr).toBe(ExitCode.ok);

    const { collectionId } = Schema.decodeSync(
      Schema.fromJsonString(Schema.Struct({ collectionId: Schema.String })),
    )(created.stdout);

    const read = async () =>
      Schema.decodeSync(
        Schema.fromJsonString(
          Schema.Struct({
            revision: Schema.String,
            titles: Schema.Array(Schema.Struct({ name: Schema.String })),
          }),
        ),
      )(
        await runSdkScript(
          `
      import { withLar } from "@lmdevv/lar/sdk";
      await withLar(async lar => console.log(JSON.stringify(await lar.movies.collections.get({collectionId:${JSON.stringify(collectionId)}}))));
    `,
          adminHome,
        ),
      );

    const issued = await runCli(
      ["auth", "api-keys", "create", "--name", `viewer-${id}`, "--scopes", "movies:read"],
      adminHome,
    );

    const { key } = Schema.decodeSync(Key)(issued.stdout);
    const reader = { ...(await install()), LAR_CORE_URL: url, LAR_CORE_API_KEY: key };
    const change = { collectionId, revision: (await read()).revision, name: "Denied" };

    const denied = await runCli(
      ["call", "movies.collections.edit", "--json", JSON.stringify(change)],
      reader,
    );

    expect(denied.code, denied.stderr).toBe(ExitCode.forbidden);
    await runSdkScript(
      `
      import assert from "node:assert/strict";
      import { withLar } from "@lmdevv/lar/sdk";

      await withLar(async lar => {
        const change = JSON.parse(process.env.CHANGE);
        const collection = await lar.movies.collections.get({ collectionId: change.collectionId });
        assert.equal(collection.revision, null);
        await assert.rejects(lar.movies.collections.edit(change), { _tag: "Forbidden" });
      });
      `,
      { ...reader, CHANGE: JSON.stringify(change) },
    );
    const restricted = await connectMcp(reader);

    try {
      const tools = await toolNames(restricted);
      expect(tools).toContain("movies_collections_get");
      expect(tools).not.toContain("movies_collections_edit");
      expect(tools).not.toContain("movies_collections_create");
      expect(tools).not.toContain("movies_collections_remove");
    } finally {
      await restricted.close();
    }

    const client = await connectMcp(adminHome);

    try {
      const { revision } = await read();

      const edited = answerOf(
        await client.callTool({
          name: "movies_collections_edit",
          arguments: { collectionId, revision, titleIds: ids },
        }),
      );

      expect(edited.isError).toBe(false);
      const saved = await read();
      expect(saved.titles.map((title) => title.name)).toEqual(names);
      expect(
        answerOf(
          await client.callTool({
            name: "movies_collections_remove",
            arguments: { collectionId, revision: saved.revision },
          }),
        ).isError,
      ).toBe(false);
    } finally {
      await client.close();
    }
  }, 60_000);

  it("sets one listener's sleep timer by CLI, reads it by SDK and cancels it over MCP", async () => {
    const armed = await runCli(
      ["music", "sleep", "set", "--mode", "timed", "--minutes", "15"],
      adminHome,
    );

    expect(armed.code, armed.stderr).toBe(ExitCode.ok);

    const read = () =>
      runSdkScript(
        `
      import { withLar } from "@lmdevv/lar/sdk";
      await withLar(async lar => console.log(JSON.stringify(await lar.music.sleep.get({}))));
    `,
        adminHome,
      );

    const timer = Schema.decodeSync(
      Schema.fromJsonString(
        Schema.Struct({
          id: Schema.String,
          target: Schema.Struct({ mode: Schema.Literal("timed"), endsAt: Schema.Finite }),
        }),
      ),
    )(armed.stdout);

    expect(timer.target.endsAt).toBeGreaterThan(Date.now());
    expect((await read()).trim()).toBe(JSON.stringify(timer));
    const client = await connectMcp(adminHome);

    try {
      expect(
        answerOf(await client.callTool({ name: "music_sleep_cancel", arguments: {} })),
      ).toEqual({ json: null, isError: false });
    } finally {
      await client.close();
    }

    expect((await read()).trim()).toBe("null");
  });

  it("reads, adds, and deletes a playlist as the saved login, the server's state following", async () => {
    const client = await connectMcp(adminHome);
    const name = `MCP ${id}`;

    const names = async () =>
      Schema.decodeUnknownSync(Playlists)(
        answerOf(await client.callTool({ name: "music_playlists_list", arguments: FIRST_PAGE }))
          .json,
      ).page.map((playlist) => playlist.name);

    const before = await names();

    const created = answerOf(
      await client.callTool({ name: "music_playlists_create", arguments: { name } }),
    );

    const { playlistId } = Schema.decodeUnknownSync(Created)(created.json);
    const afterAdd = await names();

    const removed = answerOf(
      await client.callTool({ name: "music_playlists_remove", arguments: { playlistId } }),
    );

    const afterDelete = await names();

    const again = answerOf(
      await client.callTool({ name: "music_playlists_remove", arguments: { playlistId } }),
    );

    const tools = await toolNames(client);

    await client.close();

    expect(before).not.toContain(name);
    expect(created.isError).toBe(false);
    expect(afterAdd).toContain(name);
    expect(removed).toEqual({ json: null, isError: false });
    expect(afterDelete).not.toContain(name);
    expect(again.isError).toBe(true);
    expect(tools).toEqual(
      expect.arrayContaining([
        "core_accounts_users_list",
        "movies_titles_list",
        "media_backups_restore",
      ]),
    );
  });

  it("lists a music-only key only music and signed-in tools, signing in once", async () => {
    const keyName = `mcp-music-${id}`;

    const created = await runCli(
      [
        "auth",
        "api-keys",
        "create",
        "--name",
        keyName,
        "--scopes",
        "music:read,music:play,music:edit",
      ],
      adminHome,
    );

    expect(created.code, created.stderr).toBe(ExitCode.ok);

    const { key } = Schema.decodeSync(Key)(created.stdout);

    const keySessions = async () => {
      const listed = await runCli(["auth", "sessions", "list", "--limit", "200"], adminHome);

      expect(listed.code, listed.stderr).toBe(ExitCode.ok);

      return Schema.decodeSync(Sessions)(listed.stdout).page.filter(
        (session) => session.kind === "apiKey" && session.name === keyName,
      ).length;
    };

    const sessionsBefore = await keySessions();

    const client = await connectMcp({
      ...(await install()),
      LAR_CORE_URL: url,
      LAR_CORE_API_KEY: key,
    });

    const tools = await toolNames(client);

    const reads = await Promise.all(
      [1, 2, 3].map(async () =>
        answerOf(await client.callTool({ name: "music_playlists_list", arguments: FIRST_PAGE })),
      ),
    );

    await expect(
      client.callTool({ name: "movies_titles_list", arguments: FIRST_PAGE }),
    ).rejects.toThrow("Tool 'movies_titles_list' not found");

    const sessionsAfter = await keySessions();

    await client.close();

    expect(tools).toEqual(
      expect.arrayContaining(["music_playlists_list", "core_auth_sessions_current"]),
    );
    expect(tools.filter((name) => /^(movies|media)_/u.test(name)).toSorted()).toEqual(
      [
        "media_artistArtwork_upload",
        "media_radioDirectory_artwork",
        "media_radioDirectory_facets",
        "media_radioDirectory_resolve",
        "media_radioDirectory_search",
        ...(tools.includes("music_radio_create")
          ? ["media_radioDirectory_preview", "media_radioDirectory_save"]
          : []),
      ].toSorted(),
    );
    expect(tools).not.toContain("core_accounts_users_list");
    expect(tools).not.toContain("music_playlists_share");
    expect(reads.every((read) => !read.isError)).toBe(true);
    expect(sessionsAfter - sessionsBefore).toBe(1);
  });
});
