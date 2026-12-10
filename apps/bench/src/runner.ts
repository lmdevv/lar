/**
 * The one runner every agent goes through, the dry mode's scripted ones too. It runs the agent's
 * command with the jail's shell in the cell's jail (`jail.ts`), in an empty work dir with a home
 * of its own, and hands it nothing of this session but what it names: the request in
 * `BENCH_PROMPT`, the lane's way in, its programs staged on `PATH`, its sign-in files copied into
 * its home, and its variables. What it prints on stdout is its answer and stderr is its log, both
 * written outside the cell (`Output`). An exit other than 0 that is no timeout or limit means it
 * never answered. It stops an agent that runs out of time, or prints or writes more than its
 * `Limits` allow.
 */
import { execFile, spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import type { WriteStream } from "node:fs";
import { copyFile, link, mkdir, readFile, statfs } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import type { Readable } from "node:stream";

import { copySignIns } from "./agents.ts";
import {
  findOnPath,
  inScope,
  jail,
  JAILED,
  jailEnv,
  jailShell,
  scopeEnv,
  scopeRefusals,
  scopeResult,
  scopeUnit,
  toolPath,
} from "./jail.ts";
import type { Mount } from "./jail.ts";
import { installSkills } from "./lanes.ts";
import { installMcpClient } from "./mcp-client.ts";
import type { AgentRun, AgentStart, CellDirs, Limits, McpServer, Runnable } from "./model.ts";
import { proxyEnv } from "./network.ts";
import { readScriptCalls } from "./wire.ts";

/**
 * What a finished agent process left: its exit, or the signal that ended it, whether it ran out
 * of time, how long it took, and what it ran past when the runner stopped it for that.
 */
interface Finished {
  readonly exit: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly wallMs: number;
  readonly limit: string | null;
}

/**
 * What each agent run may use, far more than any task needs. Started in a scope signed in to
 * nothing, `claude -p` peaked at 52 MB and 34 processes and threads, `codex exec` at 41 MB and 74,
 * and a `lar` call at 74 MB and 8.
 */
export const LIMITS: Limits = {
  folderBytes: 1024 ** 3,
  folderEntries: 1_000_000,
  outputBytes: 64 * 1024 ** 2,
  freeBytes: 4 * 1024 ** 3,
  memoryBytes: 4 * 1024 ** 3,
  tasks: 512,
};

const mib = (bytes: number): string => `${String(bytes / 1024 ** 2)} MiB`;

/** What a cell ran past when its scope refused it memory or new processes. */
const memoryLimit = (limits: Limits): string =>
  `used more than ${mib(limits.memoryBytes)} of memory`;

const taskLimit = (limits: Limits): string =>
  `started more than ${String(limits.tasks)} processes and threads at once`;

/**
 * Writes what `stream` prints to `path`, up to `cap` bytes, and calls `over` once when it prints
 * more. It reads and drops what follows, so the process never blocks on a full pipe.
 */
const capture = (stream: Readable, path: string, cap: number, over: () => void): WriteStream => {
  const file = createWriteStream(path);
  let printed = 0;

  stream.on("data", (chunk: Buffer) => {
    const room = cap - printed;

    if (room > 0) file.write(chunk.subarray(0, room));

    printed += chunk.length;

    if (printed > cap && printed - chunk.length <= cap) over();
  });

  return file;
};

/** A total `du` printed over the cell's read-write folders, and whether it could read them all. */
const du = (cell: CellDirs, unit: string): Promise<{ total: number; locked: boolean }> =>
  new Promise((resolve) => {
    // `-x` stays on the cell's file system, and `du` follows no link.
    const folders = [cell.work, cell.home, cell.config, cell.log];

    const env = { ...process.env, LC_ALL: "C" };

    execFile(
      "du",
      [unit, "-s", "-x", "-c", "--", ...folders],
      { env },
      (_error, stdout, stderr) => {
        resolve({
          total: Number(stdout.trim().split("\n").at(-1)?.split("\t")[0] ?? 0),
          locked: stderr.includes("Permission denied"),
        });
      },
    );
  });

/**
 * What the cell's read-write folders hold past `limits`, or null when they are within them. A
 * folder the agent locked against its owner hides what is in it, so it counts as past them. `du`
 * sees only the files in the folders, so the free space on the cell's disk is checked too: it
 * also falls for a file the agent deleted but holds open.
 */
const pastLimits = async (cell: CellDirs, limits: Limits): Promise<string | null> => {
  const { bavail, bsize } = await statfs(cell.work);

  if (bavail * bsize < limits.freeBytes)
    return `left less than ${mib(limits.freeBytes)} free on its disk`;

  const bytes = await du(cell, "-k");
  const entries = await du(cell, "--inodes");

  if (bytes.locked || entries.locked) return "locked a folder against the harness's size check";

  if (bytes.total * 1024 > limits.folderBytes)
    return `wrote more than ${mib(limits.folderBytes)} to its folders`;

  return entries.total > limits.folderEntries
    ? `made more than ${String(limits.folderEntries)} files and folders`
    : null;
};

/**
 * The environment the runner sets for every agent, on top of nothing of this session: `HOME` is
 * the jail's, so the agent's shell sources no profile of this machine, `PATH` is `path` and the
 * jail's tools, HTTPS goes through the jail's proxy, and the lane's variables.
 */
const runEnv = (start: AgentStart, path: ReadonlyArray<string>) => ({
  ...jailEnv(),
  HOME: JAILED.home,
  LANG: "C.UTF-8",
  PATH: [...new Set([...path, ...toolPath()])].join(delimiter),
  SHELL: jailShell(),
  ...proxyEnv(start.network),
  ...start.access.env,
});

/**
 * An MCP server's name as the runner hands it to an agent: part of a variable's name, so plain
 * lowercase letters, digits, and underscores.
 */
const SERVER_NAME = /^[a-z][a-z0-9_]*$/u;

/**
 * The variables that carry a lane's MCP servers to the agent, `<NAME>_MCP_URL` and
 * `<NAME>_MCP_TOKEN` for each server by name, so its token is on no command line.
 */
const mcpEnv = (servers: Readonly<Record<string, McpServer>>) =>
  Object.fromEntries(
    Object.entries(servers).flatMap(([name, server]) => {
      if (!SERVER_NAME.test(name)) throw new Error(`An MCP server cannot be named ${name}`);

      const variable = name.toUpperCase();

      return [
        [`${variable}_MCP_URL`, server.url],
        [`${variable}_MCP_TOKEN`, server.bearer],
      ];
    }),
  );

/**
 * Links a program file into this run's programs folder, or copies it across file systems, so the
 * jail shows it from a path that names no one: the jail's mount table lists each mount's source.
 */
const stageFile = async (from: string, to: string): Promise<void> => {
  await mkdir(dirname(to), { recursive: true });
  await link(from, to).catch(async (cause: unknown) => {
    if (cause instanceof Error && "code" in cause && cause.code === "EEXIST") return;

    await copyFile(from, to);
  });
};

/**
 * Stages the agent's programs under `programs/<agent>/<program>/`, and answers the mounts that show
 * each folder at `/opt/agent/<program>` and those folders, for `PATH`.
 */
const stagePrograms = async (
  agent: Runnable,
  programs: string,
): Promise<{ readonly mounts: ReadonlyArray<Mount>; readonly path: ReadonlyArray<string> }> => {
  const staged = await Promise.all(
    agent.programs.map(async (program) => {
      const folder = join(programs, agent.name, program.name);

      await Promise.all(program.files.map((file) => stageFile(file.from, join(folder, file.as))));

      return { from: folder, to: `${JAILED.programs}/${program.name}` };
    }),
  );

  return { mounts: staged, path: staged.map((mount) => mount.to) };
};

/** The process groups of the jails running now, so a run that is stopped stops them first. */
const running = new Set<number>();

/** Signals the whole process group `pid` leads. A group that has already ended is left alone. */
export const signalGroup = (pid: number, signal: NodeJS.Signals): void => {
  try {
    process.kill(-pid, signal);
  } catch (cause) {
    if (!(cause instanceof Error && "code" in cause && cause.code === "ESRCH")) throw cause;
  }
};

/** Kills every running jail, for a run that stops before its agents end. */
export const stopAgents = (): void => {
  for (const pid of running) signalGroup(pid, "SIGKILL");
};

/**
 * Runs the agent's command with the jail's shell in the cell's jail, in a user scope of its own,
 * with only `env`, writing its stdout and stderr to `output`. The jail shows the store packages
 * that what `shown` names loads. On timeout it stops the jail, and it kills the jail once it
 * prints or writes past its limits, checking its folders and its scope every second. A scope that
 * killed a process for memory has stopped the jail itself, and says so once it ends.
 */
const runJailed = async (
  start: AgentStart,
  mounts: ReadonlyArray<Mount>,
  env: Readonly<Record<string, string>>,
  shown: Readonly<Record<string, string>>,
): Promise<Finished> => {
  const jailed = await jail(
    start.cell,
    start.network,
    mounts,
    jailShell(),
    ["-c", start.agent.command],
    shown,
  );

  const unit = scopeUnit();
  const { limits } = start;

  return new Promise((resolve, reject) => {
    const started = performance.now();

    const child = spawn(
      findOnPath("systemd-run") ?? "systemd-run",
      inScope(unit, limits, findOnPath("bwrap") ?? "bwrap", jailed),
      {
        cwd: start.cell.work,
        env: scopeEnv(env),
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    if (child.pid !== undefined) running.add(child.pid);

    let timedOut = false;
    let limit: string | null = null;

    const stop = (signal: NodeJS.Signals) => {
      if (child.pid !== undefined) signalGroup(child.pid, signal);
    };

    /** Kills the jail for running past a limit; the first it ran past is the one recorded. */
    const overLimit = (what: string) => {
      limit ??= what;
      stop("SIGKILL");
    };

    const stdout = capture(child.stdout, start.output.stdout, limits.outputBytes, () => {
      overLimit(`printed more than ${mib(limits.outputBytes)} to stdout`);
    });

    const stderr = capture(child.stderr, start.output.stderr, limits.outputBytes, () => {
      overLimit(`printed more than ${mib(limits.outputBytes)} to stderr`);
    });

    let measuring = false;

    const measure = async () => {
      measuring = true;

      const [past, refused] = await Promise.all([
        pastLimits(start.cell, limits),
        child.pid === undefined ? null : scopeRefusals(child.pid, unit),
      ]);

      measuring = false;

      if (refused !== null && refused.oomKills > 0) overLimit(memoryLimit(limits));
      else if (refused !== null && refused.taskRefusals > 0) overLimit(taskLimit(limits));
      else if (past !== null) overLimit(past);
    };

    const watch = setInterval(() => {
      if (!measuring) void measure();
    }, 1000);

    // Set when the jail runs out of time: it kills a jail that did not end on being asked to.
    let kill: NodeJS.Timeout | undefined;

    const timer = setTimeout(() => {
      timedOut = true;
      stop("SIGTERM");
      kill = setTimeout(() => {
        stop("SIGKILL");
      }, 5000);
    }, start.timeoutMs);

    const stopTimers = () => {
      clearTimeout(timer);
      clearTimeout(kill);
      clearInterval(watch);
    };

    child.on("error", (error) => {
      stopTimers();
      reject(error);
    });

    /** Once the jail ended: how its scope ended, then its output, written out in full. */
    const ended = async (exit: number | null, signal: NodeJS.Signals | null) => {
      stopTimers();

      if (child.pid !== undefined) running.delete(child.pid);

      const wallMs = Math.round(performance.now() - started);

      if ((await scopeResult(unit)) === "oom-kill") limit ??= memoryLimit(limits);

      await Promise.all(
        [stdout, stderr].map(
          (file) =>
            new Promise<void>((done) => {
              file.end(done);
            }),
        ),
      );

      resolve({ exit, signal, timedOut, wallMs, limit });
    };

    child.on("close", (exit, signal) => {
      void ended(exit, signal);
    });
  });
};

/** The last lines an agent printed, in one line, for why it never answered. */
const lastLines = (text: string): string =>
  text
    .trim()
    .split("\n")
    .slice(-3)
    .map((line) => line.trim())
    .join(" ")
    .slice(0, 400);

/** How an agent that never answered ended: its exit, or the signal that ended it. */
const endedHow = (finished: Finished): string =>
  finished.exit === null
    ? `ended on ${String(finished.signal)}`
    : `exited ${String(finished.exit)}`;

/**
 * Runs one agent on one task in the cell's jail. Before the jail starts it stages the agent's
 * programs, copies the lane's skills into `/work/.agents/skills`, copies the agent's sign-in files
 * into its home, and for a scripted agent puts the dry mode's MCP client among its tools. The
 * agent's environment is its own variables under the runner's (`runEnv`), the lane's MCP servers
 * (`mcpEnv`), and the request in `BENCH_PROMPT`, which win over a variable of the same name.
 */
export const runAgent = async (start: AgentStart): Promise<AgentRun> => {
  const { agent, access, cell } = start;
  const programs = await stagePrograms(agent, start.programs);
  const client = agent.mcpClient && Object.keys(access.mcpServers).length > 0;

  await installSkills(access.skills, join(cell.work, ".agents", "skills"));
  await copySignIns(start.home, agent.signIn, cell.root);

  if (client) await installMcpClient(cell);

  const env = runEnv(start, [...access.path, ...(client ? [JAILED.bin] : []), ...programs.path]);

  const finished = await runJailed(
    start,
    programs.mounts,
    {
      ...agent.variables,
      ...env,
      ...mcpEnv(access.mcpServers),
      BENCH_PROMPT: start.prompt,
    },
    env,
  );

  const stdout = await readFile(start.output.stdout, "utf8");
  const stderr = await readFile(start.output.stderr, "utf8");
  const answered = finished.exit === 0 || finished.timedOut || finished.limit !== null;

  return {
    answer: stdout.trim(),
    exit: finished.exit,
    timedOut: finished.timedOut,
    wallMs: finished.wallMs,
    mcpCalls: agent.mcpClient ? readScriptCalls(stderr) : null,
    notRun: answered
      ? null
      : `${endedHow(finished)}: ${lastLines(stderr.trim() === "" ? stdout : stderr)}`,
    limit: finished.limit,
  };
};
