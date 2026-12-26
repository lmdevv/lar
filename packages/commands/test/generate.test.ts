import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { refusalMessage } from "../src/check.ts";
import { query } from "../src/command.ts";
import { drift, plan, write } from "../src/outputs.ts";
import type { Planned } from "../src/outputs.ts";
import { cliTarget } from "../src/targets/cli.ts";
import { platformTarget } from "../src/targets/platform.ts";
import { sdkTarget } from "../src/targets/sdk.ts";
import { skillTarget } from "../src/targets/skill.ts";
import { toolsTarget } from "../src/targets/tools.ts";
import { fixtures, mediaFixtures } from "./fixtures.ts";

const targets = [
  platformTarget("platform/commands"),
  sdkTarget("sdk/generated"),
  skillTarget("skill/references"),
  toolsTarget("tools/generated"),
  cliTarget("cli/generated"),
];

const repos: Array<string> = [];

const freshRepo = async (): Promise<string> => {
  const repo = await mkdtemp(join(tmpdir(), "media-commands-"));

  repos.push(repo);

  return repo;
};

afterEach(async () => {
  await Promise.all(repos.splice(0).map(async (repo) => rm(repo, { recursive: true })));
});

const written = async (
  repo: string,
  planned: Planned,
): Promise<{
  readonly written: ReadonlyArray<string>;
  readonly deleted: ReadonlyArray<string>;
}> => {
  const report = await write(repo, planned);

  if (!report.ok) throw new Error(`foreign files: ${report.foreign.join(", ")}`);

  return report;
};

const planOf = async (declarations: Parameters<typeof plan>[0]): Promise<Planned> => {
  const planned = await plan(declarations, mediaFixtures, targets);

  if (!planned.ok) throw new Error(planned.refusals.map(refusalMessage).join("\n"));

  return planned.planned;
};

describe("generate", () => {
  it("writes each output of the fixture list as committed", async () => {
    const planned = await planOf(fixtures);

    expect(planned.files.map((file) => file.path)).toEqual([
      "platform/commands/access.ts",
      "platform/commands/core/server.ts",
      "platform/commands/music/playlists.ts",
      "platform/commands/refs.ts",
      "platform/commands/scopes.ts",
      "platform/commands/settings.ts",
      "sdk/generated/commands.ts",
      "skill/references/core.md",
      "skill/references/music.md",
      "skill/references/media.md",
      "tools/generated/commands.ts",
      "cli/generated/sdk.d.ts",
      "cli/generated/groups.ts",
      "cli/generated/commands.ts",
    ]);

    await Promise.all(
      planned.files.map(async (file) =>
        expect(file.text).toMatchFileSnapshot(`./snapshots/${file.path}.snap`),
      ),
    );
  });

  it("orders outputs by code unit and keeps each module's alias distinct", async () => {
    const [info] = fixtures;

    const planned = await planOf(
      (["core.ab.x", "core.aZ.x", "core.fooBar.x", "core.foo.bar.y"] as const).map((name) =>
        query(name, info),
      ),
    );

    const refs = planned.files.find((file) => file.path === "platform/commands/refs.ts");

    expect(refs?.text.match(/Refs as \w+/gu)).toEqual([
      "Refs as core_aZ",
      "Refs as core_ab",
      "Refs as core_foo_bar",
      "Refs as core_fooBar",
    ]);
  });

  it("writes nothing on a second run", async () => {
    const repo = await freshRepo();
    const planned = await planOf(fixtures);

    const first = await written(repo, planned);
    const second = await written(repo, planned);

    expect(first.written).toHaveLength(planned.files.length);
    expect(second).toEqual({ ok: true, written: [], deleted: [] });
  });

  it("writes nothing when any declaration is refused", async () => {
    const { scope: _, ...unscoped } = query("core.server.health", {
      summary: "Show whether this server is up",
      scope: "public",
      args: {},
      result: fixtures[0].result,
    });

    const planned = await plan([...fixtures, unscoped], mediaFixtures, targets);

    expect(planned.ok).toBe(false);
  });

  it("writes nothing when a media command is refused or makes no MCP tool name", async () => {
    const [restore, connect] = mediaFixtures;
    const { does: _, ...unlabeled } = restore;
    const long = `media.backups.${"a".repeat(51)}`;
    const [credentials] = connect.secrets;

    const refusals = await Promise.all(
      [
        plan(fixtures, [unlabeled], targets),
        plan(fixtures, [{ ...restore, scope: "read" }], targets),
        plan(fixtures, [{ ...restore, name: "music.playlists.restore" }], targets),
        plan(fixtures, [{ ...restore, name: long }], targets),
        plan(fixtures, [restore, restore], targets),
        plan(fixtures, [{ ...connect, secrets: [{ ...credentials, field: "token" }] }], targets),
        plan(fixtures, [{ ...connect, secrets: [{ ...credentials, variable: "CREDS" }] }], targets),
      ].map(async (planned) => {
        const answer = await planned;

        return answer.ok ? [] : answer.refusals.map(refusalMessage);
      }),
    );

    expect(refusals).toEqual([
      ["media.backups.restore: refused, no does (declare one of: reads, adds, edits, deletes)"],
      [
        'media.backups.restore: refused, unknown scope "read" (declare one of: public, signed-in, account, admin, movies:read, movies:play, movies:edit, music:read, music:play, music:edit, photos:read, photos:play, photos:edit)',
      ],
      [
        "music.playlists.restore: refused, bad name: a media command is media. and its camelCase name in @lar-media/contracts",
      ],
      [
        `${long}: refused, its MCP tool name ${long.replaceAll(".", "_")} is not 1 to 64 letters, digits, and underscores (shorten or rename it)`,
      ],
      ["media.backups.restore: refused, declared more than once"],
      ["media.imports.connect: refused, its secret token is not a required argument"],
      ["media.imports.connect: refused, its secret credentials must come from LAR_ARG_CREDENTIALS"],
    ]);
  });

  it("finds an edited declaration, a hand edit, a deleted file, and a leftover", async () => {
    const repo = await freshRepo();

    await written(repo, await planOf(fixtures));
    await writeFile(
      join(repo, "platform/commands/scopes.ts"),
      "export type CallerScope = string;\n",
    );
    await rm(join(repo, "skill/references/core.md"));

    const [info, rename] = fixtures;
    const edited = await planOf([{ ...info, summary: "Show the server's name" }, rename]);

    expect(await drift(repo, edited)).toEqual([
      { kind: "stale", path: "cli/generated/commands.ts" },
      { kind: "stale", path: "cli/generated/sdk.d.ts" },
      { kind: "stale", path: "platform/commands/core/server.ts" },
      { kind: "extra", path: "platform/commands/music/playlists.ts" },
      { kind: "stale", path: "platform/commands/refs.ts" },
      { kind: "stale", path: "platform/commands/scopes.ts" },
      { kind: "stale", path: "sdk/generated/commands.ts" },
      { kind: "missing", path: "skill/references/core.md" },
      { kind: "extra", path: "skill/references/music.md" },
      { kind: "stale", path: "tools/generated/commands.ts" },
    ]);

    const report = await written(repo, edited);

    expect(report.deleted).toEqual([
      "platform/commands/music/playlists.ts",
      "skill/references/music.md",
    ]);
    expect(await drift(repo, edited)).toEqual([]);
    expect(await readFile(join(repo, "skill/references/core.md"), "utf8")).toContain(
      "Show the server's name.",
    );
  });

  it("deletes no file it did not write, and writes nothing while one sits in its folder", async () => {
    const repo = await freshRepo();
    const planned = await planOf(fixtures);
    const notes = join(repo, "platform/commands/notes.md");

    await written(repo, planned);
    await writeFile(notes, "# Notes kept by hand\n");
    await rm(join(repo, "skill/references/core.md"));

    expect(await drift(repo, planned)).toEqual([
      { kind: "foreign", path: "platform/commands/notes.md" },
      { kind: "missing", path: "skill/references/core.md" },
    ]);
    expect(await write(repo, planned)).toEqual({
      ok: false,
      foreign: ["platform/commands/notes.md"],
    });
    expect(await readFile(notes, "utf8")).toBe("# Notes kept by hand\n");
    expect(await drift(repo, planned)).toContainEqual({
      kind: "missing",
      path: "skill/references/core.md",
    });
  });

  it("refuses an output folder inside another output's folder", async () => {
    await expect(
      plan(fixtures, [], [platformTarget("out"), skillTarget("out/references")]),
    ).rejects.toThrow("An output folder holds another output's folder: out/references");
  });
});
