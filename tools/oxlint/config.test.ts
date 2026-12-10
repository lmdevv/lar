import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";

const repo = fileURLToPath(new URL("../..", import.meta.url));

/** What the config reports on a file: a rule and a piece of its message. */
interface Report {
  readonly rule: string;
  readonly message: string;
}

/** A file at `path`, from the repository root, holding `code`, and what the config reports on it. */
interface Fixture {
  readonly path: string;
  readonly code: string;
  readonly reports: ReadonlyArray<Report>;
  readonly spares: ReadonlyArray<Report>;
}

const plainTypeScript: Report = {
  rule: "eslint(no-restricted-imports)",
  message: "Write Convex functions in plain TypeScript",
};

const referenceClone: Report = {
  rule: "eslint(no-restricted-imports)",
  message: "`.repos` holds reference clones",
};

const callsOut: Report = {
  rule: "eslint(no-restricted-globals)",
  message: "Convex functions never call out",
};

const focusReturn: Report = {
  rule: "media(overlay-focus-return)",
  message: "opens an overlay",
};

const hermes: Report = {
  rule: "media(no-change-array-by-copy)",
  message: "Hermes, the iOS apps' JavaScript engine, has no array `toSorted`",
};

const sortsByCopy = `export const sorted = (items: ReadonlyArray<number>) => items.toSorted();\n`;

const untypedFailure: Report = {
  rule: "effecttsgo(effect-try-without-catch)",
  message: "Effect.try is called without a `catch` handler",
};

const readsEnvironment: Report = {
  rule: "effecttsgo(process-env)",
  message: "This code reads from `process.env`",
};

const readsHome = `export const home = process.env["HOME"];\n`;

const plainSecret: Report = {
  rule: "media(redacted-secret-config)",
  message: "`TMDB_API_KEY` names a secret",
};

const readsApiKey = `import { Config } from "effect";\n\nexport const apiKey = Config.String("TMDB_API_KEY");\n`;

const importsEffect = `import { Effect } from "effect";\n\nexport const done = Effect.void;\n`;

const importsClone = `import { Schema } from "../../../.repos/effect-smol/packages/effect/src/index.ts";\n\nexport const text = Schema.String;\n`;

const fixtures: ReadonlyArray<Fixture> = [
  // Convex functions are plain TypeScript, in every override that restricts their imports, and
  // `.repos` stays a reference at the root and in each of those overrides.
  ...[
    "packages/platform/convex/movies/titles.ts",
    "packages/platform/convex/core/auth/caller.ts",
    "packages/platform/convex/core/lib/serverFacing.ts",
  ].map((path) => ({
    path,
    code: `${importsClone}${importsEffect}`,
    reports: [plainTypeScript, referenceClone],
    spares: [],
  })),
  {
    path: "packages/platform/convex/music/tracks.ts",
    code: `import { NodeRuntime } from "@effect/platform-node";\n\nexport const runtime = NodeRuntime;\n`,
    reports: [plainTypeScript],
    spares: [],
  },
  {
    path: "packages/platform/convex/music/albums.ts",
    code: `import { v } from "convex/values";\n\nexport const albumId = v.string();\n`,
    reports: [],
    spares: [plainTypeScript],
  },
  {
    path: "apps/media/src/server.ts",
    code: importsEffect,
    reports: [],
    spares: [plainTypeScript],
  },
  ...["apps/media/src/schema.ts", "apps/mobile/music/src/lib/schema.ts"].map((path) => ({
    path,
    code: importsClone,
    reports: [referenceClone],
    spares: [],
  })),
  // Convex never calls the media service; a binding of its own named `fetch` is no call out.
  {
    path: "packages/platform/convex/core/backups.ts",
    code: `export const ping = async () => fetch("http://127.0.0.1:3000/api/health");\n`,
    reports: [callsOut],
    spares: [],
  },
  {
    path: "packages/platform/convex/core/downloads.ts",
    code: `const fetch = (item: string) => item;\n\nexport const item = fetch("track");\n`,
    reports: [],
    spares: [callsOut],
  },
  {
    path: "apps/media/src/health.ts",
    code: `export const ping = async () => fetch("http://127.0.0.1:3000/api/health");\n`,
    reports: [],
    spares: [callsOut],
  },
  // Overlays in the DOM apps return focus to their opener only after a keyboard open.
  ...["apps/web/music/src/components/ui/sheet.tsx", "packages/ui/src/components/sheet.tsx"].map(
    (path) => ({
      path,
      code: `import { Dialog } from "@base-ui/react/dialog";\n\nexport const Sheet = Dialog.Root;\n`,
      reports: [focusReturn],
      spares: [],
    }),
  ),
  // Code the iOS apps run has no array copying methods; tests and the web packages may use them.
  ...[
    "apps/mobile/movies/src/lib/browse.ts",
    "packages/mobile-core/src/pages.ts",
    "packages/player/src/queue-order.ts",
    "packages/sdk/src/platform.ts",
    "packages/contracts/src/diagnostics.ts",
  ].map((path) => ({ path, code: sortsByCopy, reports: [hermes], spares: [] })),
  ...[
    "apps/mobile/movies/src/lib/browse.test.ts",
    "packages/sdk/src/testing/stack-env.ts",
    "packages/ui/src/lib/pages.ts",
    "apps/web/music/src/lib/sorting.ts",
    "packages/platform/convex/movies/browse.ts",
  ].map((path) => ({ path, code: sortsByCopy, reports: [], spares: [hermes] })),
  // Effect.try names its failure.
  {
    path: "apps/media/src/parse.ts",
    code: `import { Effect } from "effect";\n\nexport const parse = (text: string) => Effect.try(() => JSON.parse(text));\n`,
    reports: [untypedFailure],
    spares: [],
  },
  {
    path: "apps/cli/src/parse.ts",
    code: [
      `import { Data, Effect } from "effect";`,
      "",
      `class ParseError extends Data.TaggedError("ParseError")<{ readonly cause: unknown }> {}`,
      "",
      "export const parse = (text: string) =>",
      "  Effect.try({ try: () => JSON.parse(text), catch: (cause) => new ParseError({ cause }) });",
      "",
    ].join("\n"),
    reports: [],
    spares: [untypedFailure],
  },
  // Effect code reads its settings through Config; tests, their helpers, and other code may not.
  ...[
    "apps/media/src/media-config.ts",
    "apps/cli/src/config.ts",
    "packages/sdk/src/transport.ts",
    "packages/tools/src/tools.ts",
  ].map((path) => ({ path, code: readsHome, reports: [readsEnvironment], spares: [] })),
  ...[
    "apps/media/src/http/media-http.test.ts",
    "apps/media/src/testing/fake-ffmpeg.ts",
    "apps/cli/src/invocation.ts",
    "apps/cli/scripts/build-sea.ts",
    "apps/bench/src/run.ts",
  ].map((path) => ({ path, code: readsHome, reports: [], spares: [readsEnvironment] })),
  // A setting named as a secret stays redacted.
  ...["apps/media/src/metadata/tmdb-config.ts", "packages/sdk/src/tmdb-config.ts"].map((path) => ({
    path,
    code: readsApiKey,
    reports: [plainSecret],
    spares: [],
  })),
];

/**
 * The rule and message of each report the repository's config makes on each of `fixtures`, linted
 * with type information in a scratch folder laid out like the repository, so the config's file
 * patterns match as they do here.
 */
const lint = (fixtures: ReadonlyArray<Fixture>): ReadonlyMap<string, ReadonlyArray<Report>> => {
  const scratch = mkdtempSync(join(tmpdir(), "oxlint-config-"));

  try {
    writeFileSync(
      join(scratch, "oxlint.config.mts"),
      [
        `import config from ${JSON.stringify(join(repo, "oxlint.config.ts"))};`,
        "export default {",
        "  ...config,",
        "  jsPlugins: config.jsPlugins.map((plugin) => ({",
        "    ...plugin,",
        `    specifier: new URL(plugin.specifier, ${JSON.stringify(pathToFileURL(`${repo}/`).href)}).pathname,`,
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

    for (const fixture of fixtures) {
      mkdirSync(dirname(join(scratch, fixture.path)), { recursive: true });
      writeFileSync(join(scratch, fixture.path), fixture.code);
    }

    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
    );
    const run = spawnSync(
      join(repo, "node_modules/.bin/oxlint"),
      [
        "-c",
        "oxlint.config.mts",
        "--disable-nested-config",
        "-f",
        "json",
        ...fixtures.map((fixture) => fixture.path),
      ],
      {
        cwd: scratch,
        encoding: "utf8",
        env: { ...env, OXLINT_TSGOLINT_PATH: join(repo, "node_modules/.bin/tsgolint") },
      },
    );

    if (!run.stdout.startsWith("{")) throw new Error(`oxlint failed: ${run.stderr}${run.stdout}`);

    const output: {
      diagnostics: ReadonlyArray<{ code: string; message: string; help?: string; filename: string }>;
    } = JSON.parse(run.stdout);
    const reports = new Map<string, Array<Report>>();

    // A rule's own message names what it found; a configured message arrives as the help.
    for (const { code, message, help, filename } of output.diagnostics) {
      reports.set(filename, [
        ...(reports.get(filename) ?? []),
        { rule: code, message: `${message} ${help ?? ""}` },
      ]);
    }

    return reports;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

const matching = (report: Report) =>
  expect.objectContaining({ rule: report.rule, message: expect.stringContaining(report.message) });

describe("oxlint.config.ts", () => {
  let made: ReadonlyMap<string, ReadonlyArray<Report>> = new Map();

  beforeAll(() => {
    made = lint(fixtures);
  }, 120_000);

  it.each(fixtures.flatMap(({ path, reports }) => reports.map((report) => ({ path, report }))))(
    "$path: reports $report.message",
    ({ path, report }) => {
      expect(made.get(path) ?? []).toContainEqual(matching(report));
    },
  );

  it.each(fixtures.flatMap(({ path, spares }) => spares.map((report) => ({ path, report }))))(
    "$path: spares $report.message",
    ({ path, report }) => {
      expect(made.get(path) ?? []).not.toContainEqual(matching(report));
    },
  );
});
