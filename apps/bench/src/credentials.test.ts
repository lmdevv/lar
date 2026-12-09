import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { describeCredential, findCredential } from "./credentials.ts";

describe("findCredential", () => {
  it("takes Claude Code's API key before its sign-in token, as Claude Code does", () => {
    expect(
      findCredential(
        "claude",
        { ANTHROPIC_API_KEY: "key", CLAUDE_CODE_OAUTH_TOKEN: "token" },
        false,
      ),
    ).toEqual({ kind: "variable", name: "ANTHROPIC_API_KEY", value: "key" });
    expect(findCredential("claude", { CLAUDE_CODE_OAUTH_TOKEN: "token" }, false)).toEqual({
      kind: "variable",
      name: "CLAUDE_CODE_OAUTH_TOKEN",
      value: "token",
    });
  });

  it("takes Codex's API key", () => {
    expect(
      findCredential("codex", { CODEX_API_KEY: "key", OPENAI_API_KEY: "other" }, false),
    ).toEqual({
      kind: "variable",
      name: "CODEX_API_KEY",
      value: "key",
    });
  });

  it("names the variables to set when none is, an empty one included", () => {
    expect(findCredential("claude", { ANTHROPIC_API_KEY: "" }, false)).toEqual({
      missing: "set ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN",
    });
    expect(findCredential("codex", { OPENAI_API_KEY: "other" }, false)).toEqual({
      missing: "set CODEX_API_KEY",
    });
  });

  it("names a variable, never its value, in the run file", () => {
    expect(describeCredential({ kind: "variable", name: "CODEX_API_KEY", value: "secret" })).toBe(
      "CODEX_API_KEY",
    );
  });

  describe("with --personal-sign-in", () => {
    let home = "";
    const saved = process.env["HOME"];

    beforeEach(async () => {
      home = await mkdtemp(join(tmpdir(), "bench-home-"));
      process.env["HOME"] = home;
    });

    afterEach(async () => {
      process.env["HOME"] = saved;
      await rm(home, { recursive: true, force: true });
    });

    it("takes the sign-in file, and never a variable", async () => {
      await mkdir(join(home, ".claude"));
      await writeFile(join(home, ".claude", ".credentials.json"), "{}");

      expect(findCredential("claude", { ANTHROPIC_API_KEY: "key" }, true)).toEqual({
        kind: "sign-in",
        file: join(home, ".claude", ".credentials.json"),
        at: join(".claude", ".credentials.json"),
      });
    });

    it("says which file is missing", () => {
      expect(findCredential("codex", {}, true)).toEqual({
        missing: `no sign-in file at ${join(home, ".codex", "auth.json")}`,
      });
    });
  });
});
