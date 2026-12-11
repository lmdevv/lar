import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("check-suppressions.sh", import.meta.url));

// Built from parts so this file holds no suppression itself.
const lintOff = (tool: string, form: string) => `${tool}-disable${form}`;

const typesOff = (directive: string) => `@ts-${directive}`;

const folders: Array<string> = [];

/** Runs the check over a scratch folder holding `files`, a map from path to text. */
const check = (files: Readonly<Record<string, string>>) => {
  const folder = mkdtempSync(join(tmpdir(), "check-suppressions-"));

  folders.push(folder);

  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }

  // A commit hook's GIT_DIR would point git at this repository instead of the scratch folder.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );

  return spawnSync(script, ["."], { cwd: folder, env, encoding: "utf8" });
};

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe("check-suppressions.sh", () => {
  it("reports every comment that turns a lint rule or the type checker off", () => {
    const { status, stdout, stderr } = check({
      "src/a.ts": `// ${lintOff("oxlint", "-next-line")} no-console\nconsole.log(1);\n`,
      "src/b.tsx": `/* ${lintOff("eslint", "")} */\nexport const b = 1;\n`,
      "src/c.mjs": `// ${lintOff("eslint", "-line")}\n`,
      "src/d.ts": [
        `// ${typesOff("ignore")}`,
        `// ${typesOff("expect-error")} the argument is wrong`,
        `// ${typesOff("nocheck")}`,
        "",
      ].join("\n"),
    });

    expect({ status, lines: stdout.trimEnd().split("\n").toSorted() }).toEqual({
      status: 1,
      lines: [
        `./src/a.ts:1:// ${lintOff("oxlint", "-next-line")} no-console`,
        `./src/b.tsx:1:/* ${lintOff("eslint", "")} */`,
        `./src/c.mjs:1:// ${lintOff("eslint", "-line")}`,
        `./src/d.ts:1:// ${typesOff("ignore")}`,
        `./src/d.ts:2:// ${typesOff("expect-error")} the argument is wrong`,
        `./src/d.ts:3:// ${typesOff("nocheck")}`,
      ],
    });
    expect(stderr).toBe(
      "check-suppressions: 6 comments turn a check off; fix the code or report the rule\n",
    );
  });

  it("skips generated code, vendored copies, dependencies, and files that are not code", () => {
    const off = `/* ${lintOff("eslint", "")} */\n`;

    const { status, stdout, stderr } = check({
      "packages/platform/convex/_generated/api.js": off,
      "tools/oxlint/upstream/UPSTREAM.md": "# Upstream\n",
      "tools/oxlint/upstream/rules/rule.ts": off,
      "node_modules/dependency/index.js": off,
      ".repos/effect-smol/index.ts": off,
      "docs/linting.md": off,
      "src/clean.ts": "export const clean = 1;\n",
    });

    expect({ status, stdout, stderr }).toEqual({ status: 0, stdout: "", stderr: "" });
  });
});
