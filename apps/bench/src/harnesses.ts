/**
 * The agent CLIs the benchmark drives. Each runs in the cell's jail (`jail.ts`), in an empty work
 * dir with a home of its own and none of this machine's agent configuration: no user instructions,
 * memory, skills, plugins, MCP servers, or connected apps. Each gets its bench credential as a
 * variable, or, with `--personal-sign-in`, a copy of this machine's sign-in in the cell's home,
 * which the run deletes with the cell. The harness writes the agent's event stream and stderr
 * outside the cell (`Output`) and reads the answer, tokens, cost, and steps back from there. It
 * stops an agent that prints or writes more than its `Limits` allow.
 */
import { execFile, spawn } from "node:child_process";
import { createWriteStream, realpathSync } from "node:fs";
import type { WriteStream } from "node:fs";
import { copyFile, link, mkdir, readFile, readdir, statfs, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import type { Readable } from "node:stream";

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
import type {
  Access,
  Agent,
  AgentRun,
  AgentStart,
  CellDirs,
  Harness,
  HarnessId,
  Limits,
  McpServer,
  Output,
} from "./model.ts";
import type { Network } from "./network.ts";
import { proxyEnv } from "./network.ts";
import { readClaudeTranscript, readCodexTranscript, readScriptCalls } from "./transcripts.ts";
import type { Transcript } from "./transcripts.ts";

/**
 * What a finished agent process left: its exit, whether it ran out of time, how long it took, and
 * what it ran past when the harness stopped it for that.
 */
interface Finished {
  readonly exit: number | null;
  readonly timedOut: boolean;
  readonly wallMs: number;
  readonly limit: string | null;
}

/**
 * What each agent run may use, far more than any task needs. Started in a scope with no
 * credential, `claude -p` peaked at 52 MB and 34 processes and threads, `codex exec` at 41 MB and
 * 74, and a `lar` call at 74 MB and 8.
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
 * The bare environment every agent starts from: no variable of this session reaches it. `HOME` is
 * the jail's, so the agent's shell sources no profile of this machine, and HTTPS goes through the
 * jail's proxy.
 */
const baseEnv = (access: Access, network: Network) => ({
  ...jailEnv(),
  HOME: JAILED.home,
  LANG: "C.UTF-8",
  PATH: [...access.path, ...toolPath()].join(delimiter),
  SHELL: jailShell(),
  ...proxyEnv(network),
  ...access.env,
});

/** An agent CLI on this session's `PATH`, by real path. */
const program = (name: string): string => {
  const where = findOnPath(name);

  if (where === undefined) throw new Error(`${name} is not on PATH`);

  return realpathSync(where);
};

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

/** The agent's credential, as a variable for its process, or its sign-in copied into the cell's home. */
const credentialEnv = async (start: AgentStart): Promise<Readonly<Record<string, string>>> => {
  const { credential } = start;

  if (credential === null) return {};

  if (credential.kind === "variable") return { [credential.name]: credential.value };

  const into = join(start.cell.home, credential.at);

  await mkdir(dirname(into), { recursive: true });
  await copyFile(credential.file, into);

  return {};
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
 * Runs `command` in the cell's jail, in a user scope of its own, with only `env`, writing its
 * stdout and stderr to `output`. On timeout it stops the jail, and it kills the jail once it prints
 * or writes past its limits, checking its folders and its scope every second. A scope that killed
 * a process for memory has stopped the jail itself, and says so once it ends.
 */
const runAgent = async (
  start: AgentStart,
  mounts: ReadonlyArray<Mount>,
  command: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
): Promise<Finished> => {
  const jailed = await jail(start.cell, start.network, mounts, command, args, env);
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

    const transcript = capture(child.stdout, start.output.transcript, limits.outputBytes, () => {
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
    const ended = async (exit: number | null) => {
      stopTimers();

      if (child.pid !== undefined) running.delete(child.pid);

      const wallMs = Math.round(performance.now() - started);

      if ((await scopeResult(unit)) === "oom-kill") limit ??= memoryLimit(limits);

      await Promise.all(
        [transcript, stderr].map(
          (file) =>
            new Promise<void>((done) => {
              file.end(done);
            }),
        ),
      );

      resolve({ exit, timedOut, wallMs, limit });
    };

    child.on("close", (exit) => {
      void ended(exit);
    });
  });
};

/** A TOML string or array of strings: JSON writes both the same way. */
const toml = (value: string | ReadonlyArray<string>): string => JSON.stringify(value);

/**
 * An MCP server's name as the harnesses use it: a TOML key for Codex and part of a variable's
 * name, so plain lowercase letters, digits, and underscores.
 */
const SERVER_NAME = /^[a-z][a-z0-9_]*$/u;

const checkedServers = (
  servers: Readonly<Record<string, McpServer>>,
): ReadonlyArray<readonly [string, McpServer]> =>
  Object.entries(servers).map(([name, server]) => {
    if (!SERVER_NAME.test(name)) throw new Error(`An MCP server cannot be named ${name}`);

    return [name, server] as const;
  });

/**
 * Claude Code's `--mcp-config` file for a lane's servers. It holds an HTTP server's bearer token
 * in a header, so the harness writes it into the cell and passes its path, never the token, on
 * the command line.
 */
export const claudeMcpConfig = (servers: Readonly<Record<string, McpServer>>): string =>
  JSON.stringify({
    mcpServers: Object.fromEntries(
      checkedServers(servers).map(([name, server]) => [
        name,
        server.type === "http"
          ? { type: "http", url: server.url, headers: { Authorization: `Bearer ${server.bearer}` } }
          : server,
      ]),
    ),
  });

/** Where the harness writes Claude Code's MCP config in the cell's home, and where the jail shows it. */
const CLAUDE_MCP_CONFIG = "mcp.json";

/** The variable that carries an HTTP server's bearer token to Codex, by the server's name. */
const tokenVariable = (name: string): string => `${name.toUpperCase()}_MCP_TOKEN`;

/** Codex's `-c` settings for a lane's MCP servers, and the variables those settings read. */
interface CodexMcp {
  readonly settings: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
}

/**
 * Codex's `-c` settings for a lane's servers, and the variables they read. An HTTP server's token
 * goes in a variable Codex names with `bearer_token_env_var`, never on the command line. Every
 * server's tools run without asking: `codex exec` cancels a tool that is not read-only otherwise,
 * and the jail is the agent's sandbox.
 */
export const codexMcpSettings = (servers: Readonly<Record<string, McpServer>>): CodexMcp => {
  const named = checkedServers(servers);

  return {
    settings: named.flatMap(([name, server]) => [
      ...(server.type === "http"
        ? [
            `mcp_servers.${name}.url=${toml(server.url)}`,
            `mcp_servers.${name}.bearer_token_env_var=${toml(tokenVariable(name))}`,
          ]
        : [
            `mcp_servers.${name}.command=${toml(server.command)}`,
            `mcp_servers.${name}.args=${toml(server.args)}`,
            ...Object.entries(server.env).map(
              ([key, value]) => `mcp_servers.${name}.env.${key}=${toml(value)}`,
            ),
          ]),
      `mcp_servers.${name}.default_tools_approval_mode="approve"`,
    ]),
    env: Object.fromEntries(
      named.flatMap(([name, server]) =>
        server.type === "http" ? [[tokenVariable(name), server.bearer]] : [],
      ),
    ),
  };
};

/**
 * Why the agent never had a lane's MCP server: one Claude Code reports did not connect, by its
 * status at the start, or null when each connected or is still connecting.
 */
const mcpDown = (access: Access, transcript: Transcript): string | null => {
  const down = Object.keys(access.mcpServers).flatMap((name) => {
    const status = transcript.mcpServers[name];

    return status === undefined || status === "connected" || status === "pending"
      ? []
      : [`the MCP server ${name} did not connect (${status})`];
  });

  return down.length === 0 ? null : down.join("; ");
};

const finish = async (
  output: Output,
  finished: Finished,
  transcript: Transcript,
  agent: Agent,
  access: Access,
): Promise<AgentRun> => {
  const stderr = await readFile(output.stderr, "utf8").catch(() => "");

  const crashed =
    transcript.answer === "" &&
    transcript.tokens === null &&
    finished.exit !== 0 &&
    !finished.timedOut &&
    finished.limit === null;

  const tail = stderr.trim().split("\n").slice(-3).join(" ").slice(0, 400);

  return {
    answer: transcript.answer,
    model: transcript.model ?? agent.model,
    exit: finished.exit,
    timedOut: finished.timedOut,
    wallMs: finished.wallMs,
    tokens: transcript.tokens,
    costUsd: transcript.costUsd,
    steps: transcript.steps,
    mcpCalls: transcript.mcpCalls,
    notRun:
      transcript.failure ??
      mcpDown(access, transcript) ??
      (crashed ? `exited ${String(finished.exit)} before any turn: ${tail}` : null),
    limit: finished.limit,
  };
};

/**
 * Claude Code, free to run any command, as Codex is, since the jail is its sandbox. Its home and
 * config folder are the jail's (`HOME`, `CLAUDE_CONFIG_DIR`). It loads only the work dir's project
 * settings: no user `CLAUDE.md`, rules, skills, or plugins (`--setting-sources project`), no MCP
 * server but the lane's (`--strict-mcp-config`, from a file in the cell's home), no memory, and no
 * saved session. A lane's MCP server that does not connect leaves the cell not run.
 */
const claude: Harness = {
  id: "claude",
  run: async (start) => {
    const { agent, task, cell, access } = start;
    const binary = join(start.programs, "claude");

    await stageFile(program("claude"), binary);
    await mkdir(join(cell.home, ".claude"), { recursive: true });
    await installSkills(access.skills, join(cell.work, ".claude", "skills"));
    await writeFile(join(cell.home, CLAUDE_MCP_CONFIG), claudeMcpConfig(access.mcpServers), {
      mode: 0o600,
    });

    const finished = await runAgent(
      start,
      [{ from: binary, to: `${JAILED.programs}/claude` }],
      `${JAILED.programs}/claude`,
      [
        "-p",
        "--model",
        agent.model,
        "--effort",
        agent.effort,
        "--output-format",
        "stream-json",
        "--verbose",
        "--setting-sources",
        "project",
        "--strict-mcp-config",
        "--mcp-config",
        `${JAILED.home}/${CLAUDE_MCP_CONFIG}`,
        "--no-session-persistence",
        "--permission-mode",
        "bypassPermissions",
        task.prompt,
      ],
      {
        ...baseEnv(access, start.network),
        ...(await credentialEnv(start)),
        CLAUDE_CONFIG_DIR: `${JAILED.home}/.claude`,
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
        DISABLE_AUTOUPDATER: "1",
      },
    );

    return finish(
      start.output,
      finished,
      readClaudeTranscript(await readFile(start.output.transcript, "utf8")),
      agent,
      access,
    );
  },
};

/**
 * Codex with a home of its own (`HOME`, `CODEX_HOME`), no user config or rules, no connected
 * apps, and no saved session. Its own sandbox is off, since the jail is its sandbox; it shows
 * Codex's release folder, whose helper programs Codex runs.
 */
const codex: Harness = {
  id: "codex",
  run: async (start) => {
    const { agent, task, cell, access } = start;
    const release = dirname(program("codex"));
    const staged = join(start.programs, "codex");

    await Promise.all(
      (await readdir(release)).map((name) => stageFile(join(release, name), join(staged, name))),
    );
    await mkdir(join(cell.home, ".codex"), { recursive: true });
    await installSkills(access.skills, join(cell.work, ".agents", "skills"));

    const mcp = codexMcpSettings(access.mcpServers);

    const finished = await runAgent(
      start,
      [{ from: staged, to: `${JAILED.programs}/codex` }],
      `${JAILED.programs}/codex/codex`,
      [
        "exec",
        "--json",
        "--ephemeral",
        "--skip-git-repo-check",
        "--ignore-user-config",
        "--ignore-rules",
        "--disable",
        "apps",
        "--disable",
        "browser_use",
        "--disable",
        "computer_use",
        "-C",
        JAILED.work,
        "-m",
        agent.model,
        "-c",
        `model_reasoning_effort=${toml(agent.effort)}`,
        "-c",
        `approval_policy="never"`,
        "-s",
        "danger-full-access",
        ...mcp.settings.flatMap((setting) => ["-c", setting]),
        task.prompt,
      ],
      {
        ...baseEnv(access, start.network),
        ...(await credentialEnv(start)),
        ...mcp.env,
        CODEX_HOME: `${JAILED.home}/.codex`,
      },
    );

    return finish(
      start.output,
      finished,
      readCodexTranscript(await readFile(start.output.transcript, "utf8"), agent.model),
      agent,
      access,
    );
  },
};

/**
 * Puts the dry mode's MCP client (`mcp-client.sh`) among the cell's tools as `mcp`, for the lane's
 * one HTTP server, and answers the server's name and what the script's process gets. Only the
 * script harness does this, so a model agent never has the client.
 */
const installMcpClient = async (
  access: Access,
  cell: CellDirs,
): Promise<{ readonly server: string; readonly env: Readonly<Record<string, string>> } | null> => {
  const http = checkedServers(access.mcpServers).flatMap(([name, server]) =>
    server.type === "http" ? [{ name, server }] : [],
  );

  const [only] = http;

  if (only === undefined) return null;

  if (http.length > 1) throw new Error("The scripted MCP client takes one HTTP server");

  await copyFile(join(import.meta.dirname, "mcp-client.sh"), join(cell.lib, "mcp.sh"));
  await writeFile(
    join(cell.bin, "mcp"),
    `#!${jailShell()}\nexec ${jailShell()} ${JAILED.lib}/mcp.sh "$@"\n`,
    { mode: 0o755 },
  );

  return {
    server: only.name,
    env: {
      MCP_URL: only.server.url,
      MCP_TOKEN: only.server.bearer,
      PATH: [JAILED.bin, ...access.path, ...toolPath()].join(delimiter),
    },
  };
};

/**
 * The dry mode's agent: one of the task's scripts for the lane, by family, run through the lane.
 * It prints what it says after what it runs, and that output is the answer. With an HTTP MCP
 * server it gets the scripted MCP client, whose record of calls on stderr stands in for a
 * transcript. It spends no tokens.
 */
const script: Harness = {
  id: "script",
  run: async (start) => {
    const { agent, task, access } = start;
    const chosen = task.scripts[start.lane][agent.model];

    if (chosen === undefined)
      throw new Error(`${task.id} has no ${agent.model} script for the ${start.lane} lane`);

    const says = "says" in chosen ? `cat <<'ANSWER'\n${chosen.says}\nANSWER\n` : "";
    const client = await installMcpClient(access, start.cell);

    const finished = await runAgent(
      start,
      [],
      jailShell(),
      ["-c", `set -euo pipefail\n${chosen.run}\n${says}`],
      { ...baseEnv(access, start.network), ...client?.env },
    );

    const answer = (await readFile(start.output.transcript, "utf8")).trim();
    const stderr = await readFile(start.output.stderr, "utf8").catch(() => "");

    return {
      answer,
      model: agent.model,
      exit: finished.exit,
      timedOut: finished.timedOut,
      wallMs: finished.wallMs,
      tokens: null,
      costUsd: null,
      steps: null,
      mcpCalls: client === null ? [] : readScriptCalls(stderr, client.server),
      notRun: null,
      limit: finished.limit,
    };
  },
};

/** Every harness, by id. */
export const HARNESSES: Readonly<Record<HarnessId, Harness>> = { codex, claude, script };
