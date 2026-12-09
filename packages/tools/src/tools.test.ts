import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { commands } from "./commands";
import { toolsFor, toolTable } from "./tools";

const scopesOf = (tools: ReturnType<typeof toolTable>) => new Set(tools.map((tool) => tool.scope));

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
    const signedIn = toolsFor({ scopes: [], viaKey: false });
    const musician = toolsFor({ scopes: ["music:read", "music:edit"], viaKey: false });

    expect(scopesOf(signedIn)).toEqual(new Set(["public", "signed-in"]));
    expect(scopesOf(musician)).toEqual(
      new Set(["public", "signed-in", "music:read", "music:edit"]),
    );
  });

  it("leaves out a command that refuses API keys only for a caller a key signed in", () => {
    const scopes = ["account", "music:read", "music:edit"];
    const byPassword = toolsFor({ scopes, viaKey: false }).map((tool) => tool.name);
    const byKey = toolsFor({ scopes, viaKey: true });

    expect(byPassword).toContain("music_playlists_share");
    expect(byKey.map((tool) => tool.name)).not.toContain("music_playlists_share");
    expect(byKey.some((tool) => tool.refusesKeys)).toBe(false);
  });

  it("takes a secret the CLI reads from the environment as an ordinary argument", () => {
    const connect = toolTable().find((tool) => tool.command === "media.imports.connect");

    const { required } = Schema.decodeUnknownSync(
      Schema.Struct({ required: Schema.Array(Schema.String) }),
    )(connect?.inputSchema);

    expect(required).toContain("credentials");
  });
});
