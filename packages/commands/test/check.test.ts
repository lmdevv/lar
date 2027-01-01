import { v } from "convex/values";
import type { PropertyValidators } from "convex/values";
import { describe, expect, it } from "vitest";

import { listedMediaCommands } from "@lar-media/contracts/media-commands";

import { check, checkMedia, refusalMessage, toolNameRefusals } from "../src/check.ts";
import type { Declaration } from "../src/check.ts";
import { query } from "../src/command.ts";
import { commands } from "../src/index.ts";
import { mediaDeclarationOf } from "../src/media.ts";
import { jsonSchemaType } from "../src/render.ts";

const info = {
  name: "core.server.info",
  kind: "query",
  does: "reads",
  scope: "public",
  summary: "Show this server's name and version",
  args: {},
  result: v.object({ name: v.string() }),
} as const satisfies Declaration;

const named = (name: string): Declaration => ({ ...info, name });

const refusalsOf = (declarations: ReadonlyArray<Declaration>): ReadonlyArray<string> => {
  const checked = check(declarations);

  return checked.ok ? [] : checked.refusals.map(refusalMessage);
};

describe("check", () => {
  it("refuses a command with no scope", () => {
    const { scope: _, ...unscoped } = info;

    expect(refusalsOf([unscoped])).toEqual([
      "core.server.info: refused, no scope (declare one of: public, signed-in, account, admin, movies:read, movies:play, movies:edit, music:read, music:play, music:edit)",
    ]);
  });

  it("refuses a scope or a kind it does not know", () => {
    expect(refusalsOf([{ ...info, scope: "photos:read", kind: "subscription" }])).toEqual([
      'core.server.info: refused, unknown kind "subscription" (declare it with query, mutation, or action)',
      'core.server.info: refused, unknown scope "photos:read" (declare one of: public, signed-in, account, admin, movies:read, movies:play, movies:edit, music:read, music:play, music:edit)',
    ]);
  });

  it("refuses a command that does not say what it does, or says a word it does not know", () => {
    const { does: _, ...unlabeled } = info;

    expect(
      refusalsOf([unlabeled, { ...info, name: "core.server.rename", does: "writes" }]),
    ).toEqual([
      "core.server.info: refused, no does (declare one of: reads, adds, edits, deletes)",
      'core.server.rename: refused, unknown does "writes" (declare one of: reads, adds, edits, deletes)',
    ]);
  });

  it("refuses a mutation labeled reads and a query labeled anything else", () => {
    expect(
      refusalsOf([
        { ...info, name: "core.server.rename", kind: "mutation" },
        { ...info, does: "deletes" },
        { ...info, name: "core.server.restart", kind: "action" },
      ]),
    ).toEqual([
      "core.server.rename: refused, a mutation changes state, so it cannot be labeled reads (declare adds, edits, or deletes)",
      "core.server.info: refused, a query only reads, so it cannot be labeled deletes (declare it with mutation or action)",
    ]);
  });

  it("keeps a content domain's commands on that domain's scopes and the core's off them", () => {
    expect(
      refusalsOf([
        { ...info, scope: "movies:read" },
        { ...info, name: "movies.titles.get", scope: "music:read" },
        { ...info, name: "movies.titles.list", scope: "signed-in" },
        { ...info, name: "music.tracks.list", scope: "admin" },
        { ...info, name: "music.tracks.play", scope: "public" },
        { ...info, name: "movies.titles.play", scope: "movies:play" },
        { ...info, name: "core.server.rename", scope: "admin" },
      ]),
    ).toEqual([
      "core.server.info: refused, a core command cannot declare movies:read (declare one of: public, signed-in, account, admin)",
      "movies.titles.get: refused, a movies command cannot declare music:read (declare one of: movies:read, movies:play, movies:edit)",
      "movies.titles.list: refused, a movies command cannot declare signed-in (declare one of: movies:read, movies:play, movies:edit)",
      "music.tracks.list: refused, a music command cannot declare admin (declare one of: music:read, music:play, music:edit)",
      "music.tracks.play: refused, a music command cannot declare public (declare one of: music:read, music:play, music:edit)",
    ]);
  });

  it("refuses refusesKeys on a public command, which has no session to refuse", () => {
    expect(refusalsOf([{ ...info, refusesKeys: true }])).toEqual([
      "core.server.info: refused, a public command has no session to refuse (drop refusesKeys or declare a scope)",
    ]);
  });

  it("takes a tool reach of household or never, and refuses any other", () => {
    const rename = { ...info, name: "core.server.rename", scope: "admin" } as const;

    const checked = check([
      { ...rename, tool: "never" },
      { ...rename, name: "core.server.restart", tool: "household" },
      { ...rename, name: "core.server.stop" },
    ]);

    expect(checked.ok ? checked.commands.map((command) => command.tool) : checked).toEqual([
      "never",
      "household",
      "anywhere",
    ]);
    expect(
      refusalsOf([
        { ...rename, tool: "guest" },
        { ...rename, name: "core.server.stop", tool: "anywhere" },
      ]),
    ).toEqual([
      'core.server.rename: refused, unknown tool "guest" (declare household or never, or leave it out for anywhere)',
      'core.server.stop: refused, unknown tool "anywhere" (declare household or never, or leave it out for anywhere)',
    ]);
  });

  it("counts a change as a person's unless it says background or only reads", () => {
    const change = { ...info, kind: "action", does: "adds" } as const;

    const checked = check([
      { ...change, name: "core.a.person" },
      { ...change, name: "core.b.declared", background: true },
      { ...change, name: "core.c.reads", does: "reads" },
      { ...change, name: "core.d.ticket", result: v.object({ ticket: v.string() }) },
    ]);

    expect(checked.ok ? checked.commands.map((command) => command.background) : checked).toEqual([
      false,
      true,
      true,
      false,
    ]);
  });

  it("refuses tool: household on a command that refuses API keys, which no guest-door key reaches", () => {
    expect(refusalsOf([{ ...info, scope: "admin", refusesKeys: true, tool: "household" }])).toEqual(
      [
        "core.server.info: refused, a command that refuses API keys never reaches a key at the guest address (drop tool: household, or declare never)",
      ],
    );
  });

  it("refuses v.any() wherever it sits", () => {
    expect(
      refusalsOf([
        {
          ...info,
          args: { filter: v.optional(v.record(v.string(), v.any())) },
          result: v.object({ items: v.array(v.union(v.string(), v.any())) }),
        },
      ]),
    ).toEqual([
      "core.server.info: refused, v.any() at args.filter{value} (declare the value's type)",
      "core.server.info: refused, v.any() at result.items[]|1 (declare the value's type)",
    ]);
  });

  it("refuses a declaration with no arguments or result validator", () => {
    const { args: _args, result: _result, ...bare } = info;

    expect(refusalsOf([bare])).toEqual([
      "core.server.info: refused, no Convex validator at args",
      "core.server.info: refused, no Convex validator at result",
    ]);
  });

  it("refuses a value that is not a Convex validator, and args written as v.object(...)", () => {
    const stripped = v.string();
    const wrapped: PropertyValidators = {};

    Reflect.deleteProperty(stripped, "isConvexValidator");
    Object.assign(wrapped, v.object({ name: v.string() }));

    expect(
      refusalsOf([
        { ...info, args: { name: stripped } },
        { ...info, name: "core.server.rename", args: wrapped },
      ]),
    ).toEqual([
      "core.server.info: refused, no Convex validator at args.name",
      "core.server.rename: refused, args is an object of validators, not v.object(...)",
    ]);
  });

  it("refuses a literal that has no source form", () => {
    expect(refusalsOf([{ ...info, result: v.literal(Number.NaN) }])).toEqual([
      "core.server.info: refused, a literal validator at result is not supported",
    ]);
  });

  it("refuses a summary the outputs cannot carry as written", () => {
    expect(
      ["Match a/*/b */ path", "Show `info`", "# Server", "Restart it?"].map(
        (summary) => refusalsOf([{ ...info, summary }]).length,
      ),
    ).toEqual([1, 1, 1, 1]);
  });

  it("refuses module names that differ only in case", () => {
    expect(refusalsOf([named("core.ab.x"), named("core.aB.y")])).toEqual([
      "core.ab.x: refused, its module differs from core/aB only in case, which is one file on macOS",
      "core.aB.y: refused, its module differs from core/ab only in case, which is one file on macOS",
    ]);
  });

  it("refuses an optional result and a summary that is not one line", () => {
    expect(
      refusalsOf([{ ...info, summary: "Show\nthe server", result: v.optional(v.string()) }]),
    ).toEqual([
      "core.server.info: refused, the summary must be one line of plain text with no closing punctuation, backticks, */, or leading #",
      "core.server.info: refused, the result cannot be optional (return v.union(..., v.null()) instead)",
    ]);
  });

  it("refuses names that cannot map to a Convex function", () => {
    expect(
      refusalsOf(
        [
          "core.server",
          "photos.server.info",
          "core.server.Info",
          "core.lib.info",
          "core.schema.info",
          "core.server.delete",
        ].map(named),
      ),
    ).toEqual([
      "core.server: refused, bad name: a name is a domain, a module, and a function",
      "photos.server.info: refused, bad name: a name starts with core, movies, or music",
      'core.server.Info: refused, bad name: "Info" is not camelCase letters and digits',
      "core.lib.info: refused, bad name: lib and schema are reserved module names",
      "core.schema.info: refused, bad name: lib and schema are reserved module names",
      'core.server.delete: refused, bad name: "delete" is a reserved word',
    ]);
  });

  it("refuses a name that another name would turn into a module", () => {
    expect(refusalsOf([info, named("core.server.info.detail")])).toEqual([
      "core.server.info: refused, core.server.info.detail would make its function a module too (rename one of them)",
    ]);
  });

  it("refuses a name declared twice", () => {
    expect(refusalsOf([info, query("core.server.info", info)])).toEqual([
      "core.server.info: refused, declared more than once",
    ]);
  });
});

describe("the media service's commands", () => {
  const media = listedMediaCommands.map(mediaDeclarationOf);

  it("pass every check a core command is held to", () => {
    const checked = checkMedia(media);

    expect(checked.ok ? [] : checked.refusals.map(refusalMessage)).toEqual([]);
  });

  it("refuse a tool reach they may not declare, as a core command's is refused", () => {
    const restore = media.find((each) => each.name === "media.backups.restore");
    const checked = restore === undefined ? undefined : checkMedia([{ ...restore, tool: "guest" }]);

    expect(checked?.ok === false ? checked.refusals.map(refusalMessage) : checked).toEqual([
      'media.backups.restore: refused, unknown tool "guest" (declare household or never, or leave it out for anywhere)',
    ]);
  });

  it("each make one MCP tool name, apart from every core command's", () => {
    expect(toolNameRefusals([...commands, ...media].map((each) => each.name))).toEqual([]);
  });
});

describe("toolNameRefusals", () => {
  it("refuses two names that make one tool name", () => {
    expect(toolNameRefusals(["core.a.bC", "core.a_b.c", "core.a.b_c"]).map(refusalMessage)).toEqual(
      [
        "core.a_b.c: refused, its MCP tool name core_a_b_c is also core.a.b_c's (rename one of them)",
        "core.a.b_c: refused, its MCP tool name core_a_b_c is also core.a_b.c's (rename one of them)",
      ],
    );
  });
});

describe("jsonSchemaType", () => {
  it("writes a definition out in place, and names it where it refers to itself", () => {
    expect(
      jsonSchemaType({
        schema: {
          type: "object",
          properties: { root: { $ref: "#/$defs/Folder" }, note: {} },
          required: ["root"],
        },
        definitions: {
          Folder: {
            type: "object",
            properties: {
              name: { type: "string" },
              children: { type: "array", items: { $ref: "#/$defs/Folder" } },
            },
            required: ["name", "children"],
          },
        },
      }),
    ).toBe("{ root: { name: string; children: Array<Folder> }; note?: Json }");
  });
});
