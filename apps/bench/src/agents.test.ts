import { chmod, mkdir, mkdtemp, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { agentRecord, parseAgentFile } from "./agent-file.ts";
import type { AgentFile } from "./agent-file.ts";
import { copySignIns, findNeeds, readAgentFiles } from "./agents.ts";
import { removeCell } from "./cell.ts";

let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "bench-agents-"));
});

afterEach(() => {
  removeCell(dir);
});

const VALID = {
  name: "claude",
  programs: ["claude"],
  signIn: [".claude/.credentials.json"],
  variables: [],
  command: 'exec claude -p "$BENCH_PROMPT"',
};

/** Fields of an agent file as a test writes them, right or wrong. */
interface Fields {
  readonly name?: string;
  readonly programs?: ReadonlyArray<
    string | { readonly name: string; readonly withFolder: boolean }
  >;
  readonly signIn?: ReadonlyArray<string>;
  readonly variables?: ReadonlyArray<string>;
  readonly command?: string | ReadonlyArray<string>;
  /** A key agent files do not have. */
  readonly signin?: ReadonlyArray<string>;
}

const parse = (fields: Fields): AgentFile =>
  parseAgentFile(JSON.stringify({ ...VALID, ...fields }));

describe("parseAgentFile", () => {
  it("reads a file, a program given alone defaulting to the file without its folder", () => {
    expect(parse({})).toEqual({
      name: "claude",
      programs: [{ name: "claude", withFolder: false }],
      signIn: [".claude/.credentials.json"],
      variables: [],
      command: 'exec claude -p "$BENCH_PROMPT"',
    });
  });

  it("takes a program with the folder it is in, and a command written as lines", () => {
    expect(
      parse({
        programs: [{ name: "codex", withFolder: true }, "jq"],
        command: ["set -eu", 'exec codex exec "$BENCH_PROMPT"'],
      }),
    ).toMatchObject({
      programs: [
        { name: "codex", withFolder: true },
        { name: "jq", withFolder: false },
      ],
      command: 'set -eu\nexec codex exec "$BENCH_PROMPT"',
    });
  });

  it.each([
    ["an upper-case name", { name: "Claude" }, /name/u],
    ["a name with a space", { name: "my agent" }, /name/u],
    ["a scripted agent's name", { name: "scripted-right" }, /scripted-/u],
    ["an empty command", { command: "  " }, /command/u],
    ["a program in a folder", { programs: ["bin/claude"] }, /program/u],
    ["a program named twice", { programs: ["claude", "claude"] }, /claude.*twice/u],
    ["an absolute sign-in path", { signIn: ["/etc/passwd"] }, /signIn/u],
    ["a sign-in path that climbs", { signIn: [".claude/../.ssh/id_ed25519"] }, /signIn/u],
    ["a sign-in path with an empty part", { signIn: [".claude//x"] }, /signIn/u],
    ["a sign-in path with a dot part", { signIn: ["./.claude/x"] }, /signIn/u],
    ["a variable that is not a name", { variables: ["MY-TOKEN"] }, /variable/u],
    ["a variable the run sets itself", { variables: ["HOME"] }, /HOME/u],
    ["the prompt's variable", { variables: ["BENCH_PROMPT"] }, /BENCH_PROMPT/u],
    ["a lane's MCP variable", { variables: ["LAR_MCP_TOKEN"] }, /LAR_MCP_TOKEN/u],
    ["a key it does not know", { signin: [] }, /signin/u],
  ])("refuses %s", (_what, fields, message) => {
    expect(() => parse(fields)).toThrow(message);
  });

  it("refuses a file that is not JSON", () => {
    expect(() => parseAgentFile("name: claude")).toThrow();
  });

  it("loads the example agents and judge", async () => {
    const examples = join(import.meta.dirname, "..", "agents");

    const files = readAgentFiles([
      join(examples, "claude.json"),
      join(examples, "codex.json"),
      join(examples, "judge.json"),
    ]);

    expect(files.map((file) => file.name)).toEqual(["claude", "codex", "claude-haiku"]);
    expect(files[1]?.programs).toEqual([{ name: "codex", withFolder: true }]);

    // Neither agent names a model; the judge pins a small one.
    for (const file of files.slice(0, 2)) expect(file.command).not.toMatch(/--model|\s-m\s/u);

    // The token reaches neither harness on a command line.
    for (const file of files) expect(file.command).not.toMatch(/\$\{?LAR_MCP_TOKEN/u);

    expect(await readFile(join(examples, "claude.json"), "utf8")).toContain("LAR_MCP_TOKEN");
  });
});

describe("readAgentFiles", () => {
  it("names the file that does not parse", async () => {
    const path = join(dir, "broken.json");

    await writeFile(path, JSON.stringify({ ...VALID, name: "Bad Name" }));

    expect(() => readAgentFiles([path])).toThrow(path);
  });

  it("refuses two agents with one name", async () => {
    await writeFile(join(dir, "a.json"), JSON.stringify(VALID));
    await writeFile(join(dir, "b.json"), JSON.stringify(VALID));

    expect(() => readAgentFiles([join(dir, "a.json"), join(dir, "b.json")])).toThrow(
      "Two agents are named claude",
    );
  });
});

/** A home with a sign-in file at `.claude/.credentials.json`, and a PATH with `claude`. */
const machine = async () => {
  const home = join(dir, "home");
  const bin = join(dir, "bin");
  const release = join(dir, "release");

  await mkdir(join(home, ".claude"), { recursive: true });
  await writeFile(join(home, ".claude", ".credentials.json"), "a sign-in");
  await mkdir(bin);
  await mkdir(release);
  await writeFile(join(release, "codex"), "#!/bin/sh\n", { mode: 0o755 });
  await writeFile(join(release, "codex-helper"), "#!/bin/sh\n", { mode: 0o755 });
  await writeFile(join(release, "2.1.0"), "#!/bin/sh\n", { mode: 0o755 });
  await symlink(join(release, "2.1.0"), join(bin, "claude"));
  await symlink(join(release, "codex"), join(bin, "codex"));

  return { home, path: bin, release };
};

describe("findNeeds", () => {
  it("finds each program by real path, under the name the command uses", async () => {
    const { home, path, release } = await machine();

    expect(findNeeds(parse({}), home, { PATH: path })).toEqual({
      programs: [{ name: "claude", files: [{ from: join(release, "2.1.0"), as: "claude" }] }],
      variables: {},
    });
  });

  it("finds a program with every file of its folder", async () => {
    const { home, path, release } = await machine();

    const needs = findNeeds(
      parse({ programs: [{ name: "codex", withFolder: true }], signIn: [] }),
      home,
      { PATH: path },
    );

    expect("programs" in needs ? needs.programs : needs).toEqual([
      {
        name: "codex",
        files: [
          { from: join(release, "2.1.0"), as: "2.1.0" },
          { from: join(release, "codex"), as: "codex" },
          { from: join(release, "codex-helper"), as: "codex-helper" },
        ],
      },
    ]);
  });

  it("reads each variable's value from the session, and names what is missing", async () => {
    const { home, path } = await machine();

    expect(
      findNeeds(parse({ variables: ["CLAUDE_CODE_OAUTH_TOKEN"] }), home, {
        PATH: path,
        CLAUDE_CODE_OAUTH_TOKEN: "a-plain-word",
      }),
    ).toMatchObject({ variables: { CLAUDE_CODE_OAUTH_TOKEN: "a-plain-word" } });

    expect(
      findNeeds(parse({ programs: ["gemini"], variables: ["GEMINI_TOKEN", "EMPTY"] }), home, {
        PATH: path,
        EMPTY: "",
      }),
    ).toEqual({
      missing: [
        "claude: the program gemini is not on PATH",
        "claude: the variable GEMINI_TOKEN is not set",
        "claude: the variable EMPTY is not set",
      ],
    });
  });

  it("names a sign-in file that is missing, a link, or reached through a linked folder", async () => {
    const { home, path } = await machine();

    await writeFile(join(dir, "elsewhere.json"), "someone else's");
    await symlink(join(dir, "elsewhere.json"), join(home, "linked.json"));
    await mkdir(join(dir, "folder"));
    await writeFile(join(dir, "folder", "auth.json"), "x");
    await symlink(join(dir, "folder"), join(home, ".codex"));

    expect(
      findNeeds(parse({ signIn: ["missing.json", "linked.json", ".codex/auth.json"] }), home, {
        PATH: path,
      }),
    ).toEqual({
      missing: [
        `claude: no sign-in file at ${join(home, "missing.json")}`,
        `claude: the sign-in file ${join(home, "linked.json")} is a link`,
        `claude: the sign-in file ${join(home, ".codex/auth.json")} is reached through a link`,
      ],
    });
  });

  it("names a sign-in file whose path goes through a file as missing", async () => {
    const { home, path } = await machine();

    await writeFile(join(home, "token.json"), "x");

    expect(findNeeds(parse({ signIn: ["token.json/child"] }), home, { PATH: path })).toEqual({
      missing: [`claude: no sign-in file at ${join(home, "token.json/child")}`],
    });
  });
});

describe("copySignIns", () => {
  it("copies each file into the cell's home, or its config folder for one under .config, readable by its owner alone", async () => {
    const home = join(dir, "home");
    const cell = join(dir, "cell");

    await mkdir(join(home, ".agent"), { recursive: true });
    await writeFile(join(home, ".agent", "auth.json"), "a sign-in", { mode: 0o644 });
    await mkdir(join(home, ".config", "agent"), { recursive: true });
    await writeFile(join(home, ".config", "agent", "token.json"), "another", { mode: 0o644 });
    await mkdir(cell);

    await copySignIns(home, [".agent/auth.json", ".config/agent/token.json"], cell);

    const inHome = join(cell, "home", ".agent", "auth.json");
    const inConfig = join(cell, "config", "agent", "token.json");

    expect(await readFile(inHome, "utf8")).toBe("a sign-in");
    expect(await readFile(inConfig, "utf8")).toBe("another");
    expect((await stat(inHome)).mode & 0o777).toBe(0o600);
    expect((await stat(inConfig)).mode & 0o777).toBe(0o600);
    expect((await stat(join(cell, "home", ".agent"))).mode & 0o777).toBe(0o700);
    expect((await stat(join(cell, "config", "agent"))).mode & 0o777).toBe(0o700);
  });

  it("follows no link to the file it copies", async () => {
    const home = join(dir, "home");
    const cellHome = join(dir, "cell-home");

    await mkdir(home);
    await mkdir(cellHome);
    await writeFile(join(dir, "elsewhere.json"), "someone else's");
    await symlink(join(dir, "elsewhere.json"), join(home, "auth.json"));

    await expect(copySignIns(home, ["auth.json"], cellHome)).rejects.toThrow();
    await chmod(cellHome, 0o700);
  });
});

describe("agentRecord", () => {
  it("records the file as read, with variable names and never their values", () => {
    expect(agentRecord(parse({ variables: ["CLAUDE_CODE_OAUTH_TOKEN"] }))).toEqual({
      name: "claude",
      programs: [{ name: "claude", withFolder: false }],
      signIn: [".claude/.credentials.json"],
      variables: ["CLAUDE_CODE_OAUTH_TOKEN"],
      command: 'exec claude -p "$BENCH_PROMPT"',
    });
  });
});
