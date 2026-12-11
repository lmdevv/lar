import { execFileSync, spawn } from "node:child_process";
import type { ChildProcessByStdio, ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

const packageRoot = join(import.meta.dirname, "..", "..");

const binary = join(packageRoot, "dist", "lar.js");

/** Bundles the CLI so tests run the same file users install. */
export const buildCli = (): void => {
  execFileSync(process.execPath, [join(packageRoot, "scripts", "build.ts")]);
};

/** The outcome of one `lar` invocation. */
export interface Run {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** A running `lar` process whose stderr can be read line by line. */
export interface Running {
  readonly child: ChildProcessWithoutNullStreams;
  /** Resolves with the next stderr line. */
  readonly nextErrorLine: () => Promise<string>;
  readonly done: Promise<Run>;
}

const onlyPath = (env: Readonly<Record<string, string>>) => ({
  PATH: process.env["PATH"] ?? "",
  ...env,
});

/** Collects a running CLI's output, handing out its stderr line by line. */
const watch = (
  child: ChildProcessByStdio<Writable | null, Readable, Readable>,
): Omit<Running, "child"> => {
  let stdout = "";
  let stderr = "";
  const pending: Array<(line: string) => void> = [];
  const buffered: Array<string> = [];

  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });

  createInterface({ input: child.stderr }).on("line", (line) => {
    stderr += `${line}\n`;
    const waiter = pending.shift();

    if (waiter === undefined) buffered.push(line);
    else waiter(line);
  });

  const done = new Promise<Run>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });

  const nextErrorLine = (): Promise<string> => {
    const line = buffered.shift();

    return line === undefined
      ? new Promise((resolve) => {
          pending.push(resolve);
        })
      : Promise.resolve(line);
  };

  return { nextErrorLine, done };
};

/**
 * Starts the built CLI with only PATH plus `env` in its environment, feeding `stdin` if given.
 * `null` leaves stdin a pipe that never closes, as an agent's or a CI step's often is.
 */
export const startCli = (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
  stdin: string | null = "",
): Running => {
  const child = spawn(process.execPath, [binary, ...args], { env: onlyPath(env) });
  const watched = watch(child);

  if (stdin !== null) child.stdin.end(stdin);

  return { child, ...watched };
};

/** Runs the built CLI to completion. */
export const runCli = (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
  stdin = "",
): Promise<Run> => startCli(args, env, stdin).done;

/** Runs the built CLI to completion with the file at `path` as its stdin, as `lar … < path` does. */
export const runCliOnFile = async (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
  path: string,
): Promise<Run> => {
  // Node shares a file stream with a child once the stream has opened its descriptor.
  const file = createReadStream(path);

  await once(file, "open");

  const child = spawn(process.execPath, [binary, ...args], {
    env: onlyPath(env),
    stdio: [file, "pipe", "pipe"],
  });

  file.close();

  return watch(child).done;
};

/** Creates an empty temporary directory. */
export const makeTempDir = (prefix: string): Promise<string> => mkdtemp(join(tmpdir(), prefix));

/** Removes a directory tree. */
export const removeDir = (path: string): Promise<void> =>
  rm(path, { recursive: true, force: true });

/** The permission bits of a file, such as `0o600`. */
export const permissions = async (path: string): Promise<number> => (await stat(path)).mode & 0o777;

/** Reads a UTF-8 file, such as an install's config. */
export const readText = (path: string): Promise<string> => readFile(path, "utf8");

/** Writes a script only the current user may run, such as a stand-in for mpv. */
export const writeExecutable = async (path: string, text: string): Promise<void> => {
  await writeFile(path, text);
  await chmod(path, 0o700);
};

/** Every file and directory under `path`, relative to it, sorted. */
export const listTree = async (path: string): Promise<ReadonlyArray<string>> =>
  (await readdir(path, { recursive: true })).toSorted();
