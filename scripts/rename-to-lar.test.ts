import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

/** Files that use the Lar names, or only look like the old ones, which --check passes. */
const current = {
  "package.json": '{ "name": "lar", "type": "module" }\n',
  "packages/ui/src/index.ts": 'export { Button } from "@lar-media/ui/components/button";\n',
  "apps/web/src/styles.css": "@media (min-width: 40rem) {\n  a {\n    color: red;\n  }\n}\n",
  "apps/mobile/movies/src/session/media-server.ts":
    'import { mediaServerOf } from "@/lib/media-server";\n',
  "deploy/compose/copy-media-data.sh": 'from="${1:-media_media-data}"\n',
  "docs/operations.md": [
    "## Upgrading",
    "",
    "### From 0.11 or earlier",
    "",
    "Stop `ghcr.io/lmdevv/media` first.",
    "",
    "### Backups",
    "",
    "Pull `ghcr.io/lmdevv/lar`.",
    "",
  ].join("\n"),
} satisfies Readonly<Record<string, string>>;

/** Files that still use an old name, one per stage, the lockfile among them. */
const stale = {
  "packages/ui/package.json": '{\n  "name": "@media/ui"\n}\n',
  "apps/mobile/movies/app.json": '{ "ios": { "bundleIdentifier": "dev.lmdevv.movies" } }\n',
  "deploy/compose/compose.yaml": [
    "services:",
    "  lar:",
    "    image: ghcr.io/lmdevv/media:latest",
    "    environment:",
    "      MEDIA_PORT: 8080",
    "",
  ].join("\n"),
  "apps/cli/skills/media/SKILL.md": "# Lar\n",
  "pnpm-lock.yaml": "  '@media/config':\n    specifier: workspace:*\n",
  "docs/operations.md": `${current["docs/operations.md"]}Or \`ghcr.io/lmdevv/media\`.\n`,
} satisfies Readonly<Record<string, string>>;

/** The stale files with the Lar names, the skill in its new folder. */
const renamed = {
  "packages/ui/package.json": '{\n  "name": "@lar-media/ui"\n}\n',
  "apps/mobile/movies/app.json": '{ "ios": { "bundleIdentifier": "dev.lmdevv.lar.movies" } }\n',
  "deploy/compose/compose.yaml": [
    "services:",
    "  lar:",
    "    image: ghcr.io/lmdevv/lar:latest",
    "    environment:",
    "      LAR_PORT: 8080",
    "",
  ].join("\n"),
  "apps/cli/skills/lar/SKILL.md": "# Lar\n",
  "pnpm-lock.yaml": "  '@lar-media/config':\n    specifier: workspace:*\n",
} satisfies Readonly<Record<string, string>>;

const roots: Array<string> = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A repository with a copy of the script and `files`. */
const repository = (files: Readonly<Record<string, string>>): string => {
  const root = mkdtempSync(join(tmpdir(), "rename-to-lar-"));

  roots.push(root);
  mkdirSync(join(root, "scripts"));
  copyFileSync(script, join(root, "scripts/rename-to-lar.ts"));

  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }

  execFileSync("git", ["init", "--quiet"], { cwd: root, env });

  return root;
};

const check = (root: string) =>
  spawnSync("node", [join(root, "scripts/rename-to-lar.ts"), "--check"], {
    encoding: "utf8",
    env,
  });

describe("rename-to-lar.ts --check", { timeout: 30_000 }, () => {
  it("fails with each line that still names the old product, and each file that would move", () => {
    const { status, stdout, stderr } = check(repository({ ...current, ...stale }));

    expect({ status, lines: stdout.split("\n").toSorted() }).toEqual({
      status: 1,
      lines: [
        "",
        "apps/cli/skills/media/SKILL.md: moves to apps/cli/skills/lar/SKILL.md",
        'apps/mobile/movies/app.json:1: { "ios": { "bundleIdentifier": "dev.lmdevv.movies" } }',
        "deploy/compose/compose.yaml:3:     image: ghcr.io/lmdevv/media:latest",
        "deploy/compose/compose.yaml:5:       MEDIA_PORT: 8080",
        "docs/operations.md:10: Or `ghcr.io/lmdevv/media`.",
        'packages/ui/package.json:2:   "name": "@media/ui"',
        "pnpm-lock.yaml:1:   '@media/config':",
      ],
    });
    expect(stderr).toContain("rename-to-lar: 7 lines still match");
  });

  it("passes the Lar names, names that only look alike, kept files, and the upgrade steps", () => {
    expect(check(repository({ ...current, ...renamed }))).toMatchObject({
      status: 0,
      stdout: "",
      stderr: "",
    });
  });
});
