import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";

const repo = fileURLToPath(new URL("../..", import.meta.url));

/** A file at `path` (from the repository root) holding `code`, and whether the config reports `rule` on it. */
interface Case {
  readonly rule: string;
  readonly path: string;
  readonly code: string;
  readonly reported: boolean;
}

const importsEffect = `import { Effect } from "effect";\n\nexport const done = Effect.void;\n`;

const cases: ReadonlyArray<Case> = [
  // Convex functions are plain TypeScript, in every override that restricts their imports.
  ...[
    "packages/platform/convex/movies/titles.ts",
    "packages/platform/convex/core/auth/caller.ts",
    "packages/platform/convex/core/lib/serverFacing.ts",
  ].map((path) => ({ rule: "eslint(no-restricted-imports)", path, code: importsEffect, reported: true })),
  {
    rule: "eslint(no-restricted-imports)",
    path: "packages/platform/convex/music/tracks.ts",
    code: `import { NodeRuntime } from "@effect/platform-node";\n\nexport const runtime = NodeRuntime;\n`,
    reported: true,
  },
  {
    rule: "eslint(no-restricted-imports)",
    path: "packages/platform/convex/music/albums.ts",
    code: `import { v } from "convex/values";\n\nexport const albumId = v.string();\n`,
    reported: false,
  },
  {
    rule: "eslint(no-restricted-imports)",
    path: "apps/media/src/server.ts",
    code: importsEffect,
    reported: false,
  },
];

/**
 * The rules the repository's config reports on each of `files`, linted with type information in a
 * scratch folder laid out like the repository, so the config's file patterns match as they do here.
 */
const lint = (files: ReadonlyArray<Pick<Case, "path" | "code">>): ReadonlyMap<string, ReadonlyArray<string>> => {
  const scratch = mkdtempSync(join(tmpdir(), "oxlint-config-"));

  try {
    const plugins = pathToFileURL(`${repo}/`).href;

    writeFileSync(
      join(scratch, "oxlint.config.mts"),
      [
        `import config from ${JSON.stringify(join(repo, "oxlint.config.ts"))};`,
        "export default {",
        "  ...config,",
        "  jsPlugins: config.jsPlugins.map((plugin) => ({",
        "    ...plugin,",
        `    specifier: new URL(plugin.specifier, ${JSON.stringify(plugins)}).pathname,`,
        "  })),",
        "};",
      ].join("\n"),
    );
    writeFileSync(
      join(scratch, "tsconfig.json"),
      JSON.stringify({
        extends: join(repo, "packages/config/tsconfig.base.json"),
        include: ["**/*.ts", "**/*.tsx"],
      }),
    );
    mkdirSync(join(scratch, "node_modules"));
    symlinkSync(
      realpathSync(join(repo, "packages/contracts/node_modules/effect")),
      join(scratch, "node_modules/effect"),
    );
    symlinkSync(join(repo, "node_modules/@types"), join(scratch, "node_modules/@types"));

    for (const file of files) {
      mkdirSync(dirname(join(scratch, file.path)), { recursive: true });
      writeFileSync(join(scratch, file.path), file.code);
    }

    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
    );
    const run = spawnSync(
      join(repo, "node_modules/.bin/oxlint"),
      ["-c", "oxlint.config.mts", "--disable-nested-config", "-f", "json", ...files.map((file) => file.path)],
      {
        cwd: scratch,
        encoding: "utf8",
        env: { ...env, OXLINT_TSGOLINT_PATH: join(repo, "node_modules/.bin/tsgolint") },
      },
    );

    if (!run.stdout.startsWith("{")) throw new Error(`oxlint failed: ${run.stderr}${run.stdout}`);

    const report: { diagnostics: ReadonlyArray<{ code: string; filename: string }> } = JSON.parse(
      run.stdout,
    );
    const rules = new Map<string, Array<string>>();

    for (const { code, filename } of report.diagnostics) {
      rules.set(filename, [...(rules.get(filename) ?? []), code]);
    }

    return rules;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

describe("oxlint.config.ts", () => {
  let reported: ReadonlyMap<string, ReadonlyArray<string>> = new Map();

  beforeAll(() => {
    reported = lint(cases);
  }, 120_000);

  it.each(cases)("$path: $rule reported is $reported", ({ rule, path, reported: expected }) => {
    expect((reported.get(path) ?? []).includes(rule)).toBe(expected);
  });
});
