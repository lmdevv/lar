import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { commands } from "./commands";
import { toolsFor, toolTable } from "./tools";

const scopesOf = (tools: ReturnType<typeof toolTable>) => new Set(tools.map((tool) => tool.scope));

const directoryTools = (door: "guest" | "household", scopes: ReadonlyArray<string>) =>
  toolsFor({ door, scopes, viaKey: true })
    .map((tool) => tool.name)
    .filter((name) => name.startsWith("media_radioDirectory_"))
    .toSorted();

describe("the tool table", () => {
  it("has one tool per command of the one list, named with its dots as underscores", () => {
    const tools = toolTable();

    expect(tools.map((tool) => tool.command)).toEqual(commands.map((command) => command.name));
    expect(tools.map((tool) => tool.name)).toEqual(
      commands.map((command) => command.name.replaceAll(".", "_")),
    );
    expect(new Set(tools.map((tool) => tool.name)).size).toBe(tools.length);
    expect(tools.map((tool) => tool.command)).toEqual(
      expect.arrayContaining(["music.playlists.create", "media.backups.restore"]),
    );
  });

  it("lists a caller only the commands its scopes reach, by the core's rule", () => {
    const signedIn = toolsFor({ scopes: [], viaKey: false, door: "household" });

    const musician = toolsFor({
      scopes: ["music:read", "music:edit"],
      viaKey: false,
      door: "household",
    });

    expect(scopesOf(signedIn)).toEqual(new Set(["public", "signed-in"]));
    expect(scopesOf(musician)).toEqual(
      new Set(["public", "signed-in", "music:read", "music:edit"]),
    );
  });

  it("leaves out a command that refuses API keys only for a caller a key signed in", () => {
    const scopes = ["account", "music:read", "music:edit"];

    const byPassword = toolsFor({ scopes, viaKey: false, door: "household" }).map(
      (tool) => tool.name,
    );

    const byKey = toolsFor({ scopes, viaKey: true, door: "household" });

    expect(byPassword).toContain("music_playlists_share");
    expect(byKey.map((tool) => tool.name)).not.toContain("music_playlists_share");
    expect(byKey.some((tool) => tool.refusesKeys)).toBe(false);
  });

  it("never offers the commands that open the server to the internet, whoever signed in", () => {
    const everything = toolsFor({
      scopes: ["account", "admin", "music:read", "music:edit"],
      viaKey: false,
      door: "household",
    }).map((tool) => tool.name);

    expect(everything).toContain("core_auth_apiKeys_create");
    expect(everything).not.toContain("core_accounts_users_remove");
    expect(everything).not.toContain("core_server_agents_configure");
    expect(everything).not.toContain("core_auth_apiKeys_setInternet");
    expect(
      toolTable()
        .filter((tool) => tool.tool === "never")
        .map((tool) => tool.name),
    ).toEqual([
      "core_accounts_users_remove",
      "core_auth_apiKeys_setInternet",
      "core_auth_oauth_approve",
      "core_auth_oauth_deny",
      "core_auth_oauth_lookup",
      "core_server_agents_configure",
      "photos_trash_empty",
    ]);
  });

  it("limits directory tools to household music readers and editors", () => {
    expect(directoryTools("household", ["music:read"])).toEqual([
      "media_radioDirectory_artwork",
      "media_radioDirectory_facets",
      "media_radioDirectory_resolve",
      "media_radioDirectory_search",
    ]);
    const canCreate = commands.some((command) => command.name === "music.radio.create");
    expect(directoryTools("household", ["music:edit"])).toEqual(
      canCreate ? ["media_radioDirectory_preview", "media_radioDirectory_save"] : [],
    );
    expect(directoryTools("guest", ["music:read", "music:edit"])).toEqual([]);
  });

  it("keeps a restore and the imports from a key used at the guest address", () => {
    const admin = { scopes: ["admin"], viaKey: true } as const;
    const household = toolsFor({ ...admin, door: "household" }).map((tool) => tool.name);
    const guest = toolsFor({ ...admin, door: "guest" }).map((tool) => tool.name);

    const homeOnly = [
      "media_backups_restore",
      "media_imports_connect",
      "media_imports_preview",
      "media_imports_start",
    ];

    expect(household).toEqual(expect.arrayContaining(homeOnly));
    expect(guest.filter((name) => homeOnly.includes(name))).toEqual([]);
    expect(household.filter((name) => !guest.includes(name))).toEqual(homeOnly);
  });

  it("takes a secret the CLI reads from the environment as an ordinary argument", () => {
    const connect = toolTable().find((tool) => tool.command === "media.imports.connect");

    const { required } = Schema.decodeUnknownSync(
      Schema.Struct({ required: Schema.Array(Schema.String) }),
    )(connect?.inputSchema);

    expect(required).toContain("credentials");
  });
});
