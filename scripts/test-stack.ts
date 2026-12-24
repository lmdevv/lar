import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const VALUE_FLAGS = new Set([
  "-c",
  "--config",
  "-d",
  "--dir",
  "-p",
  "--project",
  "-r",
  "--reporter",
  "-t",
  "--testNamePattern",
  "--bail",
  "--environment",
  "--exclude",
  "--hookTimeout",
  "--maxWorkers",
  "--minWorkers",
  "--mode",
  "--outputFile",
  "--pool",
  "--retry",
  "--root",
  "--sequence",
  "--shard",
  "--teardownTimeout",
  "--testTimeout",
]);

/** Options controlling how `buildVitestArgs` resolves caller-supplied paths. */
export interface BuildVitestArgsOptions {
  /** Repository root directory passed to Vitest. */
  readonly repoRoot: string;
  /** Caller working directory used to resolve user-relative file arguments. */
  readonly callerCwd: string;
  /** Package directory where the `test:stack` script runs. */
  readonly packageCwd?: string;
  /** Checks whether a resolved path exists on disk. */
  readonly exists?: (path: string) => boolean;
}

const normalizePositional = (
  arg: string,
  repoRoot: string,
  searchDirs: ReadonlyArray<string>,
  exists: (path: string) => boolean,
): string => {
  for (const dir of searchDirs) {
    const candidate = resolve(dir, arg);

    if (exists(candidate)) {
      const rel = relative(repoRoot, candidate);

      if (rel !== "" && !rel.startsWith(`..${sep}`) && rel !== "..") {
        return rel.split(sep).join("/");
      }
    }
  }

  return arg;
};

/**
 * Builds the `vitest run` argument vector for a package `test:stack` script.
 *
 * When the caller passes any positional file or filter argument, omits `defaultDir` so Vitest runs
 * only the requested targets instead of OR-ing them with the full stack directory. When the caller
 * passes only flags (such as `--shard` or `--exclude`), appends `defaultDir` to run the suite.
 */
export const buildVitestArgs = (
  defaultDir: string,
  baseArgs: ReadonlyArray<string>,
  extraArgs: ReadonlyArray<string>,
  options: BuildVitestArgsOptions,
): ReadonlyArray<string> => {
  const exists = options.exists ?? existsSync;

  const searchDirs =
    options.packageCwd !== undefined && options.packageCwd !== options.callerCwd
      ? [options.callerCwd, options.packageCwd]
      : [options.callerCwd];

  const forwarded: Array<string> = [];
  let hasPositional = false;
  let afterDoubleDash = false;
  let expectFlagValue = false;

  for (const arg of extraArgs) {
    if (expectFlagValue) {
      forwarded.push(arg);
      expectFlagValue = false;
      continue;
    }

    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }

    if (!afterDoubleDash && arg.startsWith("-")) {
      forwarded.push(arg);

      if (!arg.includes("=") && VALUE_FLAGS.has(arg)) {
        expectFlagValue = true;
      }

      continue;
    }

    hasPositional = true;
    forwarded.push(normalizePositional(arg, options.repoRoot, searchDirs, exists));
  }

  const args = ["run", ...baseArgs, ...forwarded];

  if (!hasPositional) {
    args.push(defaultDir);
  }

  return args;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , defaultDir, ...rest] = process.argv;

  if (defaultDir === undefined || defaultDir === "") {
    console.error("usage: node scripts/test-stack.ts <default-dir> [base-flags...] -- [args...]");
    process.exit(2);
  }

  const splitAt = rest.indexOf("--");
  const baseArgs = splitAt === -1 ? [] : rest.slice(0, splitAt);
  const extraArgs = splitAt === -1 ? rest : rest.slice(splitAt + 1);
  const repoRoot = resolve(import.meta.dirname, "..");
  const vitestBin = resolve(repoRoot, "node_modules", "vitest", "vitest.mjs");

  const vitestArgs = buildVitestArgs(defaultDir, baseArgs, extraArgs, {
    repoRoot,
    callerCwd: process.env["INIT_CWD"] ?? process.cwd(),
    packageCwd: process.cwd(),
  });

  const result = spawnSync(process.execPath, [vitestBin, ...vitestArgs], {
    cwd: repoRoot,
    stdio: "inherit",
    env: { ...process.env, LAR_STACK_TESTS: "1" },
  });

  process.exit(result.status ?? 1);
}
