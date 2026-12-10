/**
 * What an agent file (`agent-file.ts`) needs from this machine: the files of its programs on this
 * session's `PATH`, its sign-in files under the home, and its variables' values, found before any
 * cell; and the copies of its sign-ins a cell's home gets.
 */
import { constants, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, open, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { parseAgentFile, twice } from "./agent-file.ts";
import type { AgentFile } from "./agent-file.ts";
import { signInCopyAt } from "./cell.ts";
import { findOnPath } from "./jail.ts";
import type { Program } from "./model.ts";

/** Reads the agent files at `paths`, each error naming its file; two agents cannot share a name. */
export const readAgentFiles = (paths: ReadonlyArray<string>): ReadonlyArray<AgentFile> => {
  const files = paths.map((path) => {
    try {
      return parseAgentFile(readFileSync(path, "utf8"));
    } catch (cause) {
      throw new Error(`${path}: ${cause instanceof Error ? cause.message : String(cause)}`, {
        cause,
      });
    }
  });

  const doubled = twice(files.map((file) => file.name));

  if (doubled !== undefined) throw new Error(`Two agents are named ${doubled}`);

  return files;
};

/** What an agent file needs from this machine, found: its programs' files and its variables' values. */
export interface Needs {
  readonly programs: ReadonlyArray<Program>;
  readonly variables: Readonly<Record<string, string>>;
}

/** The files the run stages for a program found at `real`: it alone, or every file of its folder. */
const programFiles = (name: string, real: string, withFolder: boolean): Program["files"] => {
  if (!withFolder) return [{ from: real, as: name }];

  const folder = dirname(real);

  const beside = readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .toSorted()
    .map((file) => ({ from: join(folder, file), as: file }));

  return basename(real) === name ? beside : [...beside, { from: real, as: name }];
};

/**
 * Why a sign-in file at `path` under `home` cannot be copied, or null when it can: it must be a
 * plain file, reached without following a link.
 */
const signInProblem = (home: string, path: string): string | null => {
  const parts = path.split("/");
  const full = join(home, path);

  for (const [index] of parts.entries()) {
    const info = lstatSync(join(home, ...parts.slice(0, index + 1)), { throwIfNoEntry: false });
    const last = index === parts.length - 1;

    if (info === undefined) return `no sign-in file at ${full}`;

    if (info.isSymbolicLink())
      return last
        ? `the sign-in file ${full} is a link`
        : `the sign-in file ${full} is reached through a link`;

    if (last && !info.isFile()) return `the sign-in file ${full} is not a plain file`;

    if (!last && !info.isDirectory()) return `no sign-in file at ${full}`;
  }

  return null;
};

/**
 * What `file` needs from this machine, found on this session's `PATH` (`env.PATH`), in its
 * `home`, and in `env`: or, naming the agent, every program, sign-in file, and variable missing.
 * A variable set to nothing is missing.
 */
export const findNeeds = (
  file: AgentFile,
  home: string,
  env: Readonly<Record<string, string | undefined>>,
): Needs | { readonly missing: ReadonlyArray<string> } => {
  const missing: Array<string> = [];
  const programs: Array<Program> = [];

  for (const program of file.programs) {
    const where = findOnPath(program.name, env["PATH"] ?? "");

    if (where === undefined) missing.push(`the program ${program.name} is not on PATH`);
    else
      programs.push({
        name: program.name,
        files: programFiles(program.name, realpathSync(where), program.withFolder),
      });
  }

  for (const path of file.signIn) {
    const problem = signInProblem(home, path);

    if (problem !== null) missing.push(problem);
  }

  const variables: Array<readonly [string, string]> = [];

  for (const name of file.variables) {
    const value = env[name] ?? "";

    if (value === "") missing.push(`the variable ${name} is not set`);
    else variables.push([name, value]);
  }

  return missing.length > 0
    ? { missing: missing.map((why) => `${file.name}: ${why}`) }
    : { programs, variables: Object.fromEntries(variables) };
};

/**
 * Copies each sign-in file under `home` into the cell at `cell`, where the jail shows it at the
 * same place under the agent's home (`signInCopyAt`), readable by its owner alone, in folders only
 * its owner can open. It opens each file without following a link and writes each copy only where
 * none is, so a link the cell holds cannot send it elsewhere.
 */
export const copySignIns = async (
  home: string,
  paths: ReadonlyArray<string>,
  cell: string,
): Promise<void> => {
  await Promise.all(
    paths.map(async (path) => {
      const handle = await open(
        join(home, path),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );

      try {
        if (!(await handle.stat()).isFile()) throw new Error(`${path} is not a plain file`);

        const into = join(cell, signInCopyAt(path));

        await mkdir(dirname(into), { recursive: true, mode: 0o700 });
        await writeFile(into, await handle.readFile(), { mode: 0o600, flag: "wx" });
      } finally {
        await handle.close();
      }
    }),
  );
};
