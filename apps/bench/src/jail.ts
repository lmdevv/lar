/**
 * The jail every agent runs in: bubblewrap (`bwrap` on `PATH`) with system programs read-only, of
 * the Nix store only the packages its programs load, user, process, IPC, host name, network, and
 * cgroup namespaces of its own, no way to make another user namespace, and an `/etc` that names no
 * one. Of the cell it shows the lane's programs and `/etc` read-only and the agent's work, home,
 * `lar` config, and call log read-write, each at a fixed path (`JAILED`), so no path of this
 * machine or name of the task appears; everything else, the root included, is read-only. It sees
 * no home folder, no mounted disk, no `/run` and so no Docker socket, no `/sys`, no process
 * outside it, none of this machine's configuration in the store, no kernel command line, disk
 * list, `/proc/fs`, or interrupt list, and of the network only what `network.ts` relays: the
 * stack and HTTPS to public addresses. Its mount table still names the disk device its read-only
 * folders come from, and `/proc` still shows the CPU, memory, uptime, boot id, kernel version, and
 * the kernel's device lists. No file there grows past `FILE_BYTES`, and its memory-backed `/tmp`
 * and `/dev/shm` are small.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";

import { makeCell, removeCell } from "./cell.ts";
import { relayArgs } from "./jail-relay.ts";
import type { CellDirs, Limits } from "./model.ts";
import { PROXY_SOCKET, RELAY, STACK_SOCKET } from "./network.ts";
import type { Network } from "./network.ts";
import { runProcess } from "./stack.ts";

/** A file or folder of this machine the jail shows, read-only, at another path. */
export interface Mount {
  readonly from: string;
  readonly to: string;
}

/** Where the jail shows each of the cell's folders, the agent programs, and the network folder. */
export const JAILED = {
  bin: "/opt/tools/bin",
  lib: "/opt/tools/lib",
  work: "/work",
  home: "/home/agent",
  config: "/home/agent/.config",
  log: "/var/log/tools",
  programs: "/opt/agent",
  net: "/opt/net",
} as const;

/** The jail's host name. */
const HOSTNAME = "devbox";

const MIB = 1024 * 1024;

/** The most one file in the jail can hold: every process there inherits the limit and cannot raise it. */
const FILE_BYTES = 256 * MIB;

/** The most the jail's memory-backed folders can hold, so an agent cannot fill this machine's memory with files. */
const TMP_BYTES = 128 * MIB;

const SHM_BYTES = 16 * MIB;

/**
 * Files of `/proc` that name this machine's boot settings, disks, and network devices, which the
 * jail shows empty.
 */
const HIDDEN_PROC = ["/proc/cmdline", "/proc/partitions", "/proc/diskstats", "/proc/interrupts"];

/** Folders of `/proc` that name this machine's disks, which the jail shows empty. */
const HIDDEN_PROC_DIRS = ["/proc/fs"];

/**
 * Runs its arguments with the file size limit set and core dumps off, as hard limits, so every
 * process the agent starts inherits them.
 */
const LIMITED = `ulimit -c 0 && ulimit -f ${String(FILE_BYTES / 1024)} && exec "$0" "$@"`;

/** System folders programs load from, where this machine has them. */
const SYSTEM = ["/bin", "/usr", "/lib", "/lib64", "/sbin"];

/** Where Nix keeps packages. */
const STORE = "/nix/store";

/** The CA bundle, where programs look for it. */
const CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";

/** Tools an agent's shell commands may need besides the lane's. */
const TOOLS = [
  "node",
  "jq",
  "curl",
  "grep",
  "rg",
  "find",
  "sed",
  "awk",
  "sort",
  "head",
  "bash",
  "sh",
  "unshare",
];

/** Where `command` is on `path`, by default this session's `PATH`. */
export const findOnPath = (
  command: string,
  path: string = process.env["PATH"] ?? "",
): string | undefined =>
  path
    .split(delimiter)
    .map((dir) => join(dir, command))
    .find((candidate) => existsSync(candidate));

/** The folders of the tools, by real path, which the jail shows since they are in the store. */
export const toolPath = (): ReadonlyArray<string> => {
  const found = new Set<string>([dirname(realpathSync(process.execPath))]);

  for (const tool of TOOLS) {
    const where = findOnPath(tool);

    if (where !== undefined) found.add(dirname(realpathSync(where)));
  }

  return [...found];
};

/** The shell the jail's user logs in with, by real path. */
export const jailShell = (): string => realpathSync(findOnPath("bash") ?? "/bin/sh");

/**
 * Variables programs in the jail need to start. On NixOS a program built elsewhere, such as
 * Claude Code, loads through nix-ld, whose settings point into `/run`: the jail gets their real
 * paths in the store instead.
 */
export const jailEnv = (): Readonly<Record<string, string>> => {
  const loader = process.env["NIX_LD"];
  const libraries = (process.env["NIX_LD_LIBRARY_PATH"] ?? "").split(delimiter);

  const nixLd: ReadonlyArray<readonly [string, string]> =
    loader !== undefined && existsSync(loader)
      ? [
          ["NIX_LD", realpathSync(loader)],
          [
            "NIX_LD_LIBRARY_PATH",
            libraries
              .filter((dir) => dir !== "" && existsSync(dir))
              .map((dir) => realpathSync(dir))
              .join(delimiter),
          ],
        ]
      : [];

  return Object.fromEntries([["SSL_CERT_FILE", CA_BUNDLE], ...nixLd]);
};

/** The store package a real path lies in, such as `/nix/store/<hash>-bash-5.3`, if it has one. */
const storePackage = (path: string): ReadonlyArray<string> => {
  const found = /^\/nix\/store\/[^/]+/u.exec(path);

  return found === null || !existsSync(found[0]) ? [] : [found[0]];
};

/** Where the links in the system folders lead, which on NixOS is into the store. */
const systemLinks = (): ReadonlyArray<string> =>
  ["/bin", "/usr/bin", "/lib64", "/sbin"]
    .flatMap((dir) => (existsSync(dir) ? readdirSync(dir).map((name) => join(dir, name)) : []))
    .flatMap((path) => (existsSync(path) ? [realpathSync(path)] : []));

/**
 * The store packages `programs` load, with all they depend on: the jail shows these and no
 * other, since the rest of the store holds this machine's configuration, such as its users and
 * their settings.
 */
const storeClosure = async (programs: ReadonlyArray<string>): Promise<ReadonlyArray<string>> => {
  if (!existsSync(STORE)) return [];

  const query = findOnPath("nix-store");

  if (query === undefined) {
    throw new Error("This machine has a Nix store but no nix-store on PATH to list what to show");
  }

  const roots = [...new Set([...programs, ...systemLinks()].flatMap(storePackage))];
  const { stdout } = await promisify(execFile)(query, ["--query", "--requisites", ...roots]);

  return stdout.split("\n").filter((line) => line !== "");
};

/** What a jail's user scope holds it to. */
export type ScopeLimits = Pick<Limits, "memoryBytes" | "tasks">;

/** What `systemd-run` needs to reach this session's user manager, which the jail drops. */
const SESSION = ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"];

/** A new name for a jail's user scope. */
export const scopeUnit = (): string => `lar-bench-${randomBytes(6).toString("hex")}`;

/**
 * `systemd-run`'s arguments for running `command` in a user scope of its own named `unit`, which
 * holds every process in it to `limits`: the memory they use together, with no swap, and how many
 * processes and threads run at once. A jail it starts is the scope's only process tree, so an
 * agent that runs away takes only its own cell down, not this machine's session. It passes `args`
 * on as written: `systemd-run` would otherwise fill in each `${NAME}` in them from the scope's
 * environment, putting a variable's value into the agent's command text.
 */
export const inScope = (
  unit: string,
  limits: ScopeLimits,
  command: string,
  args: ReadonlyArray<string>,
): ReadonlyArray<string> => [
  "--user",
  "--scope",
  "--quiet",
  "--expand-environment=no",
  `--unit=${unit}`,
  "-p",
  `MemoryMax=${String(limits.memoryBytes)}`,
  "-p",
  "MemorySwapMax=0",
  "-p",
  `TasksMax=${String(limits.tasks)}`,
  "--",
  command,
  ...args,
];

/** `env` with what `systemd-run` needs to reach this session's user manager. */
export const scopeEnv = (env: Readonly<Record<string, string>>) => ({
  ...env,
  ...Object.fromEntries(
    SESSION.flatMap((name) => {
      const value = process.env[name];

      return value === undefined ? [] : [[name, value]];
    }),
  ),
});

/** What the kernel refused the processes of a running scope: memory, and new processes. */
export interface ScopeRefusals {
  readonly oomKills: number;
  readonly taskRefusals: number;
}

/** The count a cgroup events file gives `key`, such as `oom_kill 1`. */
const eventCount = (events: string, key: string): number =>
  Number(
    events
      .split("\n")
      .find((line) => line.startsWith(`${key} `))
      ?.slice(key.length + 1) ?? 0,
  );

/**
 * What the kernel has refused the processes in scope `unit`, read from its cgroup while process
 * `pid` runs in it, or null before the scope holds it or after it ended.
 */
export const scopeRefusals = async (pid: number, unit: string): Promise<ScopeRefusals | null> => {
  try {
    const line = (await readFile(`/proc/${String(pid)}/cgroup`, "utf8")).trim();

    if (!line.endsWith(`/${unit}.scope`)) return null;

    const group = join("/sys/fs/cgroup", line.slice(line.indexOf("::") + 2));

    const [memory, pids] = await Promise.all([
      readFile(join(group, "memory.events"), "utf8"),
      readFile(join(group, "pids.events"), "utf8"),
    ]);

    return { oomKills: eventCount(memory, "oom_kill"), taskRefusals: eventCount(pids, "max") };
  } catch {
    return null;
  }
};

/**
 * How scope `unit` ended, once its processes have: systemd's result, such as `oom-kill` when the
 * kernel killed one of them for memory and systemd then stopped the rest. Then systemd forgets it.
 */
export const scopeResult = async (unit: string): Promise<string> => {
  const run = promisify(execFile);
  const scope = `${unit}.scope`;

  const result = await run("systemctl", ["--user", "show", "--property=Result", "--value", scope], {
    env: process.env,
  }).then(
    ({ stdout }) => stdout.trim(),
    () => "",
  );

  await run("systemctl", ["--user", "reset-failed", scope], { env: process.env }).catch(
    () => undefined,
  );

  return result;
};

/**
 * Writes the jail's `/etc` into the cell and answers `bwrap`'s arguments for running `command`
 * in the jail's work dir, behind the relay that gives it the stack and the proxy, with `mounts`
 * shown read-only. Of the store it shows what the jail's tools, `mounts`, `command`, and the
 * programs `env` names (on `PATH` or by path) load.
 */
export const jail = async (
  cell: CellDirs,
  network: Network,
  mounts: ReadonlyArray<Mount>,
  command: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
): Promise<ReadonlyArray<string>> => {
  const { uid, gid } = userInfo();
  const node = realpathSync(process.execPath);

  const files: ReadonlyArray<readonly [string, string]> = [
    ["passwd", `agent:x:${String(uid)}:${String(gid)}:agent:${JAILED.home}:${jailShell()}\n`],
    ["group", `agent:x:${String(gid)}:\n`],
    ["hosts", "127.0.0.1 localhost\n"],
    ["nsswitch.conf", "hosts: files\n"],
    ["resolv.conf", "# No name server: names resolve through the HTTPS proxy.\n"],
  ];

  const empty = join(cell.etc, "empty");
  const emptyDir = join(cell.etc, "empty.d");

  await Promise.all([
    ...files.map(([name, text]) => writeFile(join(cell.etc, name), text)),
    writeFile(empty, ""),
    mkdir(emptyDir, { recursive: true }),
  ]);

  const shown: ReadonlyArray<Mount> = [
    ...files.map(([name]) => ({ from: join(cell.etc, name), to: `/etc/${name}` })),
    ...(existsSync(CA_BUNDLE) ? [{ from: realpathSync(CA_BUNDLE), to: CA_BUNDLE }] : []),
    { from: cell.bin, to: JAILED.bin },
    { from: cell.lib, to: JAILED.lib },
    { from: network.dir, to: JAILED.net },
    ...mounts,
  ];

  const writable: ReadonlyArray<Mount> = [
    { from: cell.work, to: JAILED.work },
    { from: cell.home, to: JAILED.home },
    { from: cell.config, to: JAILED.config },
    { from: cell.log, to: JAILED.log },
  ];

  const packages = await storeClosure([
    ...toolPath(),
    jailShell(),
    node,
    ...Object.values({ ...jailEnv(), ...env }).flatMap((value) => value.split(delimiter)),
    ...shown.map((mount) => mount.from),
    command,
  ]);

  return [
    // The scope's `systemd-run` needed these; the agent does not.
    ...SESSION.flatMap((name) => ["--unsetenv", name]),
    "--unshare-user",
    "--disable-userns",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--unshare-net",
    "--unshare-cgroup",
    "--hostname",
    HOSTNAME,
    "--die-with-parent",
    ...SYSTEM.flatMap((dir) => (existsSync(dir) ? ["--ro-bind", dir, dir] : [])),
    ...packages.flatMap((path) => ["--ro-bind", path, path]),
    "--proc",
    "/proc",
    ...HIDDEN_PROC.flatMap((file) => ["--ro-bind", empty, file]),
    ...HIDDEN_PROC_DIRS.flatMap((dir) => ["--ro-bind", emptyDir, dir]),
    "--dev",
    "/dev",
    "--size",
    String(SHM_BYTES),
    "--tmpfs",
    "/dev/shm",
    "--remount-ro",
    "/dev",
    "--size",
    String(TMP_BYTES),
    "--tmpfs",
    "/tmp",
    ...writable.flatMap((mount) => ["--bind", mount.from, mount.to]),
    ...shown.flatMap((mount) => ["--ro-bind", mount.from, mount.to]),
    // Last, once bwrap has made every mount point in it.
    "--remount-ro",
    "/",
    "--chdir",
    JAILED.work,
    "--",
    jailShell(),
    "-c",
    LIMITED,
    node,
    `${JAILED.net}/${RELAY}`,
    ...relayArgs(
      [
        { port: network.stackPort, socket: `${JAILED.net}/${STACK_SOCKET}` },
        { port: network.proxyPort, socket: `${JAILED.net}/${PROXY_SOCKET}` },
      ],
      command,
      args,
    ),
  ];
};

/**
 * What only the jail and its scope show, each as `name=value`, and what the jail lacks without
 * it: the probe prints the scope's limits before it starts the jail, and the probe's script prints
 * the rest. A command run without the jail, or a jail missing a namespace or its scope, reads this
 * machine's instead.
 */
const facts = (limits: ScopeLimits) =>
  [
    { name: "interfaces", jailed: "lo", lacks: "a network of its own" },
    { name: "hostname", jailed: HOSTNAME, lacks: "a host name of its own" },
    { name: "cgroup", jailed: "0::/", lacks: "a cgroup namespace of its own" },
    { name: "userns", jailed: "refused", lacks: "user namespaces turned off" },
    { name: "memory", jailed: String(limits.memoryBytes), lacks: "a memory limit of its own" },
    { name: "swap", jailed: "0", lacks: "swap turned off" },
    { name: "tasks", jailed: String(limits.tasks), lacks: "a process limit of its own" },
  ] as const;

/**
 * Node code the scope runs before the jail: it prints the limits of the cgroup it is in, then runs
 * the command it was given and exits as that does. Node and not a shell, since this machine's
 * shell may load its own settings when its input is a socket, as a pipe from Node is.
 */
const SCOPE_PROBE = `
const { readFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const read = (path) => { try { return readFileSync(path, "utf8").trim(); } catch { return "missing"; } };
const group = "/sys/fs/cgroup" + read("/proc/self/cgroup").replace(/^0::/, "");
console.log("memory=" + read(group + "/memory.max"));
console.log("swap=" + read(group + "/memory.swap.max"));
console.log("tasks=" + read(group + "/pids.max"));
const ran = spawnSync(process.argv[1], process.argv.slice(2), { stdio: "inherit" });
process.exit(ran.status ?? 1);
`;

/** Node code that prints what only the jail shows of its `facts`. */
const PROBE = `
const { readFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const read = (path) => readFileSync(path, "utf8").trim();
const interfaces = read("/proc/net/dev").split("\\n").slice(2).map((line) => line.split(":")[0].trim());
const userns = spawnSync("unshare", ["--user", "true"]);
console.log("interfaces=" + interfaces.join(","));
console.log("hostname=" + read("/proc/sys/kernel/hostname"));
console.log("cgroup=" + read("/proc/self/cgroup"));
console.log("userns=" + (userns.error ? "unknown: " + userns.error.message : userns.status === 0 ? "made" : "refused"));
`;

/** The first of `facts` that `printed` does not give as the jail does, or null when it gives all. */
const missingFact = (printed: string, limits: ScopeLimits): string | null => {
  const got = new Map(
    printed
      .split("\n")
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );

  const fact = facts(limits).find(({ name, jailed }) => got.get(name) !== jailed);

  return fact === undefined
    ? null
    : `the jail lacks ${fact.lacks}: ${fact.name} ${got.get(fact.name) ?? "missing"}, expected ${fact.jailed}`;
};

/**
 * Why this machine cannot run the jail, or null when it can. It starts the jail `jail` builds on
 * `network`, in a cell of its own at `root` and a user scope held to `limits`, with a probe that
 * reads what only the jail and its scope show (`facts`), and checks each. `bwrap` on `PATH` is
 * not enough: a kernel that restricts unprivileged user namespaces, or a network namespace that
 * cannot be set up, stops the jail before its command runs, and a jail that starts without a
 * namespace shows this machine's. A host without user scopes, or one that does not hand memory
 * and process limits to them, runs no jail.
 */
export const jailProblem = async (
  root: string,
  network: Network,
  limits: ScopeLimits,
): Promise<string | null> => {
  const bwrap = findOnPath("bwrap");

  if (bwrap === undefined) return "bwrap is not on PATH";

  const systemdRun = findOnPath("systemd-run");

  if (systemdRun === undefined) {
    return "systemd-run is not on PATH: each jail runs in a user scope that holds its memory and processes";
  }

  try {
    const cell = await makeCell(root);
    const env = { ...jailEnv(), HOME: JAILED.home, PATH: toolPath().join(delimiter) };
    const node = realpathSync(process.execPath);

    const jailed = await jail(cell, network, [], node, ["-e", PROBE], env);

    const ran = await runProcess(
      systemdRun,
      inScope(scopeUnit(), limits, node, ["-e", SCOPE_PROBE, bwrap, ...jailed]),
      scopeEnv(env),
    );

    if (ran.code === 0 && ran.stdout.trim() !== "") return missingFact(ran.stdout.trim(), limits);

    const lines = ran.stderr
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");

    // bwrap says why in one line; a program that died says it on its error's line.
    const said =
      lines.find((line) => /^(?:bwrap:|\w*Error\b)/u.test(line)) ?? lines.slice(0, 3).join(" ");

    return `the jail did not start (exit ${String(ran.code)}): ${said === "" ? "it printed nothing" : said}`;
  } catch (cause) {
    return `the jail could not be built: ${cause instanceof Error ? cause.message : String(cause)}`;
  } finally {
    removeCell(root);
  }
};
