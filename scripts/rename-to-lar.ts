// Renames the product from [media] to Lar in the files git tracks or would track (ADS-443), one
// stage per pull request of the rename. A stage is a list of exact patterns. A run rewrites only
// what still matches, so a second run changes nothing, and a branch cut before a stage landed
// catches up by rerunning that stage after its rebase.
//
//   node scripts/rename-to-lar.ts [stage...]          rewrite, with every stage when none is named
//   node scripts/rename-to-lar.ts --check [stage...]  print each line a run would still change,
//                                                     and exit 1 when there is one
//
// Stages:
//
//   scope   the workspace scope @media/* becomes @lar/*, and the root package media becomes lar
//
// After a run, `pnpm install` rewrites pnpm-lock.yaml from the package files, and `pnpm fmt`
// rewraps the lines the shorter names let fit. The script never writes the lockfile itself, and
// --check reads it.
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

interface Rule {
  readonly pattern: RegExp;
  readonly replacement: string;
  /** The one file the rule rewrites; every file when absent. */
  readonly file?: string;
}

const stages: ReadonlyMap<string, ReadonlyArray<Rule>> = new Map([
  [
    "scope",
    [
      // The CLI's service keys name its npm package, @lmdevv/media, which this stage keeps.
      { pattern: /@media\/cli\//gu, replacement: "@lmdevv/media/" },
      // `\/` is the slash in a regular expression's source. CSS `@media (` queries have no slash.
      { pattern: /@media(\\?\/)/gu, replacement: "@lar$1" },
      // The scope's own folder in a node_modules.
      { pattern: /node_modules\/@media(?![\w.-])/gu, replacement: "node_modules/@lar" },
      { pattern: /"name": "media"/gu, replacement: '"name": "lar"', file: "package.json" },
    ],
  ],
]);

/**
 * Files no stage rewrites: this script and its test, which spell out the old names, and the
 * decision record that chose the [media] names, which its amendment brings up to date.
 */
const kept: ReadonlySet<string> = new Set([
  "scripts/rename-to-lar.ts",
  "scripts/rename-to-lar.test.ts",
  "docs/decisions/0001-one-repo-named-media.md",
]);

const LOCKFILE = "pnpm-lock.yaml";

const usage = "usage: node scripts/rename-to-lar.ts [--check] [stage...]";

const args = process.argv.slice(2);

const check = args.includes("--check");

const named = args.filter((arg) => arg !== "--check");

if (named.some((name) => !stages.has(name))) {
  console.error(usage);
  console.error(`stages: ${[...stages.keys()].join(", ")}`);
  process.exit(2);
}

const rules = (named.length === 0 ? [...stages.keys()] : named).flatMap(
  (name) => stages.get(name) ?? [],
);

/** `text`, from the file at `path`, with every rule for that file applied in order. */
const renamed = (path: string, text: string): string => {
  let result = text;

  for (const rule of rules) {
    if (rule.file === undefined || rule.file === path) {
      result = result.replace(rule.pattern, rule.replacement);
    }
  }

  return result;
};

/**
 * The file's text, or none for a symlink, a submodule, a deleted file, or a binary one. Latin-1
 * keeps every byte as it is, and the patterns are ASCII, so a rewrite never touches other bytes.
 */
const textOf = (path: string): string | undefined => {
  if (lstatSync(path, { throwIfNoEntry: false })?.isFile() !== true) return undefined;

  const bytes = readFileSync(path);

  return bytes.includes(0) ? undefined : bytes.toString("latin1");
};

/** Each line of the file a run would change, as `path:line: text`. */
const stale = (path: string, text: string): ReadonlyArray<string> =>
  text
    .split("\n")
    .flatMap((line, index) =>
      renamed(path, line) === line
        ? []
        : [`${path}:${String(index + 1)}: ${Buffer.from(line, "latin1").toString("utf8")}`],
    );

process.chdir(fileURLToPath(new URL("..", import.meta.url)));

const listed = execFileSync(
  "git",
  ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
  { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
);

const paths = [...new Set(listed.split("\0"))].filter((path) => path !== "" && !kept.has(path));

if (check) {
  const lines = paths.flatMap((path) => {
    const text = textOf(path);

    return text === undefined ? [] : stale(path, text);
  });

  for (const line of lines) console.log(line);

  if (lines.length > 0) {
    console.error(`rename-to-lar: ${String(lines.length)} lines still match`);
    process.exitCode = 1;
  }
} else {
  let rewritten = 0;

  for (const path of paths) {
    const text = path === LOCKFILE ? undefined : textOf(path);

    if (text === undefined) continue;

    const result = renamed(path, text);

    if (result !== text) {
      writeFileSync(path, result, "latin1");
      rewritten += 1;
    }
  }

  console.log(`rename-to-lar: rewrote ${String(rewritten)} files`);

  if (rewritten > 0) console.log("rename-to-lar: run pnpm fmt to rewrap the lines it shortened");

  const lockfile = textOf(LOCKFILE);

  if (lockfile !== undefined && renamed(LOCKFILE, lockfile) !== lockfile) {
    console.log(`rename-to-lar: run pnpm install to rewrite ${LOCKFILE}`);
  }
}
