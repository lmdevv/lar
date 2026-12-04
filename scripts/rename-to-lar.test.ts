import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("rename-to-lar.ts", import.meta.url));

/**
 * The environment without git's own variables. A commit hook sets them to this repository's index,
 * and the temporary repository's git calls must not reach it.
 */
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
);

/** Each fixture file before the `scope` stage, and after it. */
const files = [
  {
    path: "package.json",
    before:
      '{\n  "name": "media",\n  "type": "module",\n  "devDependencies": { "@media/config": "workspace:*" }\n}\n',
    after:
      '{\n  "name": "lar",\n  "type": "module",\n  "devDependencies": { "@lar/config": "workspace:*" }\n}\n',
  },
  {
    path: "packages/ui/package.json",
    before: '{\n  "name": "@media/ui"\n}\n',
    after: '{\n  "name": "@lar/ui"\n}\n',
  },
  {
    path: "apps/web/src/page.tsx",
    before: 'import { Button } from "@media/ui/components/button";\n',
    after: 'import { Button } from "@lar/ui/components/button";\n',
  },
  {
    path: "apps/web/src/styles.css",
    before: "@media (min-width: 40rem) {\n  a {\n    color: red;\n  }\n}\n",
    after: "@media (min-width: 40rem) {\n  a {\n    color: red;\n  }\n}\n",
  },
  {
    path: "apps/cli/src/output.ts",
    before: 'Context.Service<Output, Interface>()("@media/cli/Output");\n',
    after: 'Context.Service<Output, Interface>()("@lmdevv/media/Output");\n',
  },
  {
    path: "packages/sdk/src/import-boundary.test.ts",
    before: 'const imports = /from "@media\\/(platform|server)/u;\n',
    after: 'const imports = /from "@lar\\/(platform|server)/u;\n',
  },
  {
    path: "deploy/Dockerfile",
    before:
      "RUN mkdir -p /out/node_modules/@media && cp -r config /out/node_modules/@media/config\n",
    after: "RUN mkdir -p /out/node_modules/@lar && cp -r config /out/node_modules/@lar/config\n",
  },
  {
    path: ".github/ci.yml",
    before:
      'pnpm --filter "@media/mobile-$APP" bundle\nnpx @lmdevv/media\ncurl https://u:p@media.example\n',
    after:
      'pnpm --filter "@lar/mobile-$APP" bundle\nnpx @lmdevv/media\ncurl https://u:p@media.example\n',
  },
  {
    path: "apps/cli/package.json",
    before: '{\n  "name": "media"\n}\n',
    after: '{\n  "name": "media"\n}\n',
  },
  {
    path: "docs/decisions/0001-one-repo-named-media.md",
    before: "- Workspace scope `@media/*`.\n",
    after: "- Workspace scope `@media/*`.\n",
  },
  {
    path: "pnpm-lock.yaml",
    before: "  '@media/config':\n    specifier: workspace:*\n",
    after: "  '@media/config':\n    specifier: workspace:*\n",
  },
] as const;

const roots: Array<string> = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A repository with a copy of the script and every fixture file in its `before` form. */
const repository = (): string => {
  const root = mkdtempSync(join(tmpdir(), "rename-to-lar-"));

  roots.push(root);
  mkdirSync(join(root, "scripts"));
  copyFileSync(script, join(root, "scripts/rename-to-lar.ts"));

  for (const file of files) {
    mkdirSync(dirname(join(root, file.path)), { recursive: true });
    writeFileSync(join(root, file.path), file.before);
  }

  execFileSync("git", ["init", "--quiet"], { cwd: root, env });
  execFileSync("git", ["add", "."], { cwd: root, env });

  return root;
};

const run = (root: string, ...args: ReadonlyArray<string>) =>
  spawnSync("node", [join(root, "scripts/rename-to-lar.ts"), ...args], { encoding: "utf8", env });

const contents = (root: string) => files.map((file) => readFileSync(join(root, file.path), "utf8"));

describe("rename-to-lar.ts", { timeout: 30_000 }, () => {
  it("renames the workspace scope and the root package, and nothing else", () => {
    const root = repository();

    const { status, stdout } = run(root, "scope");

    expect({ status, stdout }).toEqual({
      status: 0,
      stdout: [
        "rename-to-lar: rewrote 7 files",
        "rename-to-lar: run pnpm fmt to rewrap the lines it shortened",
        "rename-to-lar: run pnpm install to rewrite pnpm-lock.yaml",
        "",
      ].join("\n"),
    });
    expect(contents(root)).toEqual(files.map((file) => file.after));
  });

  it("changes nothing on a second run", () => {
    const root = repository();

    run(root);

    const { status, stdout } = run(root);

    expect({ status, stdout }).toEqual({
      status: 0,
      stdout:
        "rename-to-lar: rewrote 0 files\nrename-to-lar: run pnpm install to rewrite pnpm-lock.yaml\n",
    });
    expect(contents(root)).toEqual(files.map((file) => file.after));
  });

  it("reports what still names the old scope, the lockfile included", () => {
    const root = repository();

    expect(run(root, "--check", "scope")).toMatchObject({
      status: 1,
      stdout: [
        '.github/ci.yml:1: pnpm --filter "@media/mobile-$APP" bundle',
        'apps/cli/src/output.ts:1: Context.Service<Output, Interface>()("@media/cli/Output");',
        'apps/web/src/page.tsx:1: import { Button } from "@media/ui/components/button";',
        "deploy/Dockerfile:1: RUN mkdir -p /out/node_modules/@media && cp -r config /out/node_modules/@media/config",
        'package.json:2:   "name": "media",',
        'package.json:4:   "devDependencies": { "@media/config": "workspace:*" }',
        'packages/sdk/src/import-boundary.test.ts:1: const imports = /from "@media\\/(platform|server)/u;',
        'packages/ui/package.json:2:   "name": "@media/ui"',
        "pnpm-lock.yaml:1:   '@media/config':",
        "",
      ].join("\n"),
    });

    run(root, "scope");
    writeFileSync(join(root, "pnpm-lock.yaml"), "  '@lar/config':\n    specifier: workspace:*\n");

    expect(run(root, "--check")).toMatchObject({ status: 0, stdout: "", stderr: "" });
  });

  it("refuses a stage it doesn't know", () => {
    const root = repository();

    expect(run(root, "unknown")).toMatchObject({ status: 2, stdout: "" });
    expect(contents(root)).toEqual(files.map((file) => file.before));
  });
});
