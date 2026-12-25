import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { parseCLI } from "vitest/node";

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

const POSITIONAL_PROBE = "__lar_test_stack_positional_probe__";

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

const parseFilters = (
  baseArgs: ReadonlyArray<string>,
  extraArgs: ReadonlyArray<string>,
): ReadonlyArray<string> | undefined => {
  try {
    return parseCLI(["vitest", "run", ...baseArgs, ...extraArgs], {
      allowUnknownOptions: true,
    }).filter;
  } catch {
    return undefined;
  }
};

/**
 * Builds the `vitest run` argument vector for a package `test:stack` script.
 *
 * Uses Vitest's own CLI parser (`parseCLI`) to detect positional file or filter arguments across
 * every Vitest flag and optional-value flag (such as `--silent passed-only`). When any positional
 * target is present, omits `defaultDir` so Vitest runs only the requested targets instead of OR-ing
 * them with the full stack directory. When only flags are passed (including after a forwarded `--`
 * separator from `pnpm`), appends `defaultDir` to keep the run scoped to the package suite.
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

  // Strip a leading forwarding separator (`pnpm ... test:stack -- --shard=1/4`) while preserving
  // normal flag classification for the remaining arguments.
  const cleanedExtra = extraArgs[0] === "--" ? extraArgs.slice(1) : extraArgs;
  const filters = parseFilters(baseArgs, cleanedExtra);

  if (filters === undefined || filters.length === 0) {
    return ["run", ...baseArgs, ...cleanedExtra, defaultDir];
  }

  const forwarded = [...cleanedExtra];
  let filterIndex = 0;

  for (let index = 0; index < forwarded.length && filterIndex < filters.length; index += 1) {
    const current = forwarded[index];

    if (current === undefined || current !== filters[filterIndex]) {
      continue;
    }

    const probeArgs = [...forwarded];
    probeArgs[index] = POSITIONAL_PROBE;
    const probed = parseFilters(baseArgs, probeArgs);

    if (probed?.[filterIndex] === POSITIONAL_PROBE) {
      forwarded[index] = normalizePositional(current, options.repoRoot, searchDirs, exists);
      filterIndex += 1;
    }
  }

  return ["run", ...baseArgs, ...forwarded];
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
