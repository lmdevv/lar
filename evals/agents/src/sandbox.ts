import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";

import { parseClaudeState } from "./schemas.ts";

/** A cell's folders on disk. Everything the agent writes lands under `root`. */
export interface Cell {
  readonly root: string;
  /** Files the agent changed in the workspace; the rest stay in the base checkout. */
  readonly changes: string;
  readonly home: string;
  readonly standIns: string;
  readonly records: string;
}

export interface Setup {
  /** Repository checkout with its dependencies, mounted read-only under the cell. */
  readonly base: string;
  /** Where the agent finds the workspace; the same path as real sessions use. */
  readonly workspace: string;
  /** The checkout whose project memory the agent gets; worktrees share the main checkout's. */
  readonly memoryOf: string;
  readonly profile: "live" | "bare";
  /** Folder copied over the cell's home, on top of the profile. */
  readonly homeOverlay: string;
}

const user = homedir();

const which = (name: string): string =>
  execFileSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim();

/** Finds a program on PATH, or in nixpkgs when the machine has Nix and the program is not installed. */
const program = (name: string, nixPackage: string): string => {
  try {
    return which(name);
  } catch {
    const out = execFileSync(
      which("nix"),
      ["build", "--no-link", "--print-out-paths", `nixpkgs#${nixPackage}`],
      { encoding: "utf8" },
    ).trim();

    return join(out.split("\n")[0] ?? "", "bin", name);
  }
};

const bwrap = program("bwrap", "bubblewrap");

const pasta = program("pasta", "passt");

export const makeCell = (root: string): Cell => {
  const cell = {
    root,
    changes: join(root, "changes"),
    home: join(root, "home"),
    standIns: join(root, "stand-ins"),
    records: join(root, "records"),
  };

  for (const dir of [
    cell.changes,
    cell.home,
    cell.standIns,
    cell.records,
    join(root, "work"),
    join(root, "tmp"),
  ])
    mkdirSync(dir, { recursive: true });
  writeFileSync(join(root, "resolv.conf"), `nameserver ${nameserver}\n`);
  cells.add(cell);

  return cell;
};

const copy = (from: string, to: string): void => {
  if (!existsSync(from)) return;
  mkdirSync(dirname(to), { recursive: true });
  cpSync(from, to, { recursive: true, verbatimSymlinks: true });
};

/** The name Claude Code gives the folder that holds a checkout's sessions and memory. */
export const projectFolder = (workspace: string): string => workspace.replaceAll(/[/.]/gu, "-");

/**
 * Fills the cell's home. `live` mirrors this machine's own Claude Code setup: rules, skills,
 * plugins, settings, and the project's memory. `bare` holds only the sign-in and the shell, which is
 * what a new contributor has.
 */
export const fillHome = (cell: Cell, setup: Setup): void => {
  const claude = join(cell.home, ".claude");
  mkdirSync(claude, { recursive: true });

  const state = parseClaudeState(readFileSync(join(user, ".claude.json"), "utf8"));

  const kept = Object.entries(state).filter(
    ([key]) => key !== "projects" && key !== "mcpServers" && key !== "githubRepoPaths",
  );

  writeFileSync(
    join(cell.home, ".claude.json"),
    JSON.stringify({
      ...Object.fromEntries(kept),
      projects: { [setup.workspace]: { hasTrustDialogAccepted: true } },
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    join(cell.home, ".gitconfig"),
    "[user]\n\tname = lmdev\n\temail = lmdev@users.noreply.github.com\n[init]\n\tdefaultBranch = main\n",
  );
  copy(join(user, ".zshrc"), join(cell.home, ".zshrc"));
  copy(join(user, ".zshenv"), join(cell.home, ".zshenv"));

  if (setup.profile === "live") {
    for (const name of ["rules", "skills", "settings.json", "CLAUDE.md"])
      copy(join(user, ".claude", name), join(claude, name));
    copy(join(user, ".agents", "skills"), join(cell.home, ".agents", "skills"));
    copy(
      join(user, ".claude", "projects", projectFolder(setup.memoryOf), "memory"),
      join(claude, "projects", projectFolder(setup.workspace), "memory"),
    );
  }

  if (existsSync(setup.homeOverlay)) cpSync(setup.homeOverlay, cell.home, { recursive: true });
};

export const writeStandIns = (cell: Cell, programs: Readonly<Record<string, string>>): void => {
  for (const [name, body] of Object.entries(programs)) {
    const record = `/tmp/.records/${name}`;
    writeFileSync(
      join(cell.standIns, name),
      `#!/usr/bin/env bash\n{ printf '%s\\0' "$@"; printf '\\n\\0'; } >>${record}\n${body}\n`,
      { mode: 0o755 },
    );
  }
};

/** Reads the calls a stand-in recorded, one array of arguments per call. */
export const readStandIn = (cell: Cell, name: string): readonly (readonly string[])[] => {
  const file = join(cell.records, name);

  if (!existsSync(file)) return [];
  const calls: string[][] = [[]];

  for (const field of readFileSync(file, "utf8").split("\0").slice(0, -1))
    if (field === "\n") calls.push([]);
    else calls.at(-1)?.push(field);

  return calls.slice(0, -1);
};

const passedThrough = [
  "LANG",
  "TERM",
  "USER",
  "LOGNAME",
  "LOCALE_ARCHIVE",
  "TZDIR",
  "NIX_LD",
  "NIX_LD_LIBRARY_PATH",
  "NIX_PATH",
  "NIX_PROFILES",
  "__NIXOS_SET_ENVIRONMENT_DONE",
];

/** The parts of this machine a cell sees. Anything else, such as /run and its sockets, is absent. */
const system = ["/nix", "/etc", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/sys"];

/** A program can talk to a socket in a read-only folder, and the Nix daemon acts for its user. */
const nixDaemon = "/nix/var/nix/daemon-socket";

/** NixOS reaches its installed programs and graphics drivers through these links. */
const systemLinks = ["/run/current-system", "/run/opengl-driver"];

const resolver = realpathSync("/etc/resolv.conf");

/** Where a cell asks for names; pasta passes the question on to this machine's first nameserver. */
const nameserver = "169.254.1.1";

const hostNameserver =
  /^nameserver\s+(\S+)/mu.exec(readFileSync(resolver, "utf8"))?.[1] ?? "127.0.0.1";

export interface Command {
  readonly argv: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly input?: string;
  readonly signedIn: boolean;
  readonly timeoutMs: number;
  readonly memoryMax: string;
}

export interface Ran {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number | undefined;
  readonly timedOut: boolean;
}

/**
 * Runs a command in the cell: the base checkout with the cell's changes over it, the cell's own
 * home, its own process and network namespace, and no way to this machine's services or files.
 */
export const runIn = (cell: Cell, setup: Setup, command: Command): Promise<Ran> => {
  if (stopping) return Promise.reject(new Error("stopped"));

  const binds = [
    ...system.map((path) => ["--ro-bind-try", path, path]),
    ...(existsSync(nixDaemon) ? [["--tmpfs", nixDaemon]] : []),
    ...systemLinks.flatMap((path) =>
      existsSync(path) ? [["--symlink", realpathSync(path), path]] : [],
    ),
    ["--ro-bind", join(cell.root, "resolv.conf"), resolver],
    ["--dev", "/dev"],
    ["--proc", "/proc"],
    ["--bind", join(cell.root, "tmp"), "/tmp"],
    ["--bind", cell.records, "/tmp/.records"],
    ["--bind", cell.home, user],
    ["--ro-bind-try", join(user, ".local/share/claude"), join(user, ".local/share/claude")],
    ...(existsSync(join(user, ".local/share/pnpm"))
      ? [["--ro-bind", join(user, ".local/share/pnpm"), join(user, ".local/share/pnpm")]]
      : []),
    ["--ro-bind", cell.standIns, "/tmp/.bin"],
    ...(command.signedIn
      ? [
          [
            "--ro-bind",
            join(user, ".claude/.credentials.json"),
            join(user, ".claude/.credentials.json"),
          ],
        ]
      : []),
    ...(setup.profile === "live" && existsSync(join(user, ".claude/plugins"))
      ? [["--ro-bind", join(user, ".claude/plugins"), join(user, ".claude/plugins")]]
      : []),
    ["--overlay-src", setup.base],
    ["--overlay", cell.changes, join(cell.root, "work"), setup.workspace],
    ["--chdir", setup.workspace],
  ].flat();

  const path = ["/tmp/.bin", join(user, ".local/bin"), ...(process.env["PATH"] ?? "").split(":")]
    .filter(
      (dir) =>
        dir.startsWith("/nix/") ||
        dir.startsWith("/run/") ||
        dir.startsWith("/etc/") ||
        dir.startsWith("/usr/") ||
        dir === "/bin" ||
        dir.startsWith("/tmp/.bin") ||
        dir === join(user, ".local/bin"),
    )
    .join(":");

  const env = {
    ...Object.fromEntries(
      passedThrough.flatMap((name) =>
        process.env[name] === undefined ? [] : [[name, process.env[name]]],
      ),
    ),
    HOME: user,
    PATH: path,
    SHELL: process.env["SHELL"] ?? "/bin/sh",
    ...command.env,
  };

  units += 1;
  const unit = `lar-agent-eval-${process.pid}-${units}.scope`;

  const argv = [
    "--user",
    "--scope",
    `--unit=${unit}`,
    "--quiet",
    "--collect",
    "-p",
    `MemoryMax=${command.memoryMax}`,
    "-p",
    "OOMPolicy=continue",
    "--",
    pasta,
    "--config-net",
    "--no-map-gw",
    "--dns-forward",
    nameserver,
    "--dns-host",
    hostNameserver,
    // Without these, pasta forwards every port that listens on this machine's loopback, both ways.
    ...["-t", "-u", "-T", "-U"].flatMap((flag) => [flag, "none"]),
    "--quiet",
    "--",
    bwrap,
    "--die-with-parent",
    "--unshare-user",
    "--uid",
    String(process.getuid?.() ?? 1000),
    "--gid",
    String(process.getgid?.() ?? 100),
    "--unshare-pid",
    "--unshare-ipc",
    ...binds,
    "--",
    "env",
    "-i",
    ...Object.entries(env).map(([name, value]) => `${name}=${value}`),
    ...command.argv,
  ];

  return new Promise((resolve) => {
    const child = spawn(which("systemd-run"), argv, {
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });

    const out: string[] = [];
    const decoder = new StringDecoder("utf8");
    let partial = "";
    const err: Buffer[] = [];
    let timedOut = false;

    const closed = new Promise<void>((ended) => {
      child.once("close", () => ended());
    });

    running.set(unit, closed);
    child.stdout.on("data", (chunk: Buffer) => {
      const lines = (partial + decoder.write(chunk)).split("\n");
      partial = lines.pop() ?? "";

      // A long shell command repeats its output in progress events, which can pass 500 MB.
      for (const line of lines) if (!line.startsWith('{"type":"tool_progress"')) out.push(line);
    });
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));

    const timer = setTimeout(() => {
      timedOut = true;
      spawnSync("systemctl", ["--user", "kill", "--signal=KILL", unit]);
    }, command.timeoutMs);

    child.on("close", (code) => {
      clearTimeout(timer);
      running.delete(unit);
      resolve({
        stdout: [...out, partial + decoder.end()].join("\n"),
        stderr: Buffer.concat(err).toString("utf8"),
        code: code ?? undefined,
        timedOut,
      });
    });
    child.stdin.end(command.input ?? "");
  });
};

export const removeCell = (cell: Cell): Promise<void> =>
  new Promise((resolve) => {
    // The overlay's work folder is mode 000 until its owner opens it.
    // Detached, so that a signal to this process group does not stop it halfway.
    const script = 'chmod u+rwx "$1/work/work" 2>/dev/null; rm -rf -- "$1"';
    spawn("sh", ["-c", script, "sh", cell.root], { stdio: "ignore", detached: true }).on(
      "close",
      () => {
        cells.delete(cell);
        resolve();
      },
    );
  });

let units = 0;

/** The cells' scopes, each with the end of its processes. */
const running = new Map<string, Promise<void>>();

const cells = new Set<Cell>();

let stopping = false;

/** When the run itself is stopped, ends its cells and removes them: they hold a copy of the sign-in's account. */
export const stopOnSignal = (keep: boolean): void => {
  const stop = async (): Promise<void> => {
    stopping = true;

    for (const unit of running.keys())
      spawnSync("systemctl", ["--user", "kill", "--signal=KILL", unit]);

    await Promise.race([
      Promise.all(running.values()),
      new Promise((resume) => setTimeout(resume, 5000)),
    ]);

    if (!keep) await Promise.all([...cells].map((cell) => removeCell(cell)));
    process.exit(130);
  };

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.once(signal, () => void stop());
};

/** Installs dependencies with the base seen at the workspace path, which pnpm records and checks. */
export const installBase = (base: string, workspace: string): void => {
  execFileSync(
    bwrap,
    [
      "--dev-bind",
      "/",
      "/",
      "--bind",
      base,
      workspace,
      "--chdir",
      workspace,
      "--",
      "pnpm",
      "install",
      "--frozen-lockfile",
      "--prefer-offline",
    ],
    { stdio: "inherit" },
  );
};
