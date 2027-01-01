import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import type { Case } from "./model.ts";
import { installBase, runIn, type Cell, type Setup } from "./sandbox.ts";

export const checkout = resolve(import.meta.dirname, "../../..");

export const cache = join(homedir(), ".cache/lar-agent-evals");

/** Saved real sessions, which hold private work. */
export const replays = join(cache, "replays");

/** Saved sessions with bad habits in them, for `run.ts --deep`. */
export const deepIndex = join(replays, "habits.json");

/** The files under test: what the repository gives an agent. */
const tooling = ["AGENTS.md", "CLAUDE.md", ".agents", ".claude", "scripts", "lefthook.yml"];

const git = (...args: string[]): string =>
  execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8", maxBuffer: 1 << 28 }).trim();

/** Where real sessions find the repository, so memory and rules that name its path still apply. */
export const workspace = dirname(git("rev-parse", "--path-format=absolute", "--git-common-dir"));

export const claudeProgram = (): string =>
  realpathSync(execFileSync("sh", ["-c", "command -v claude"], { encoding: "utf8" }).trim());

/** A folder that holds the tooling: a checkout as it is on disk, or a git ref unpacked. */
export const toolingFolder = (source: string): string => {
  if (existsSync(source)) return resolve(source);

  const sha = git("rev-parse", "--verify", `${source}^{commit}`);
  const folder = join(cache, "tooling", sha);

  if (!existsSync(folder)) {
    mkdirSync(dirname(folder), { recursive: true });
    const unpacked = mkdtempSync(`${folder}-`);
    const present = tooling.filter((path) => git("ls-tree", sha, "--", path) !== "");
    execFileSync("sh", [
      "-c",
      `git -C "$1" archive "$2" -- ${present.join(" ")} | tar -x -C "$3"`,
      "sh",
      checkout,
      sha,
      unpacked,
    ]);
    renameSync(unpacked, folder);
  }

  return folder;
};

/** One checkout of the pinned commit with its dependencies installed, shared read-only by every cell. */
export const baseCheckout = (): string => {
  const sha = readFileSync(join(checkout, "evals/agents/base-commit"), "utf8").trim();
  const base = join(cache, `base-${sha.slice(0, 12)}`);

  if (existsSync(join(base, "node_modules"))) return base;

  const source = git("rev-parse", "--path-format=absolute", "--git-common-dir");
  mkdirSync(cache, { recursive: true });
  execFileSync("git", ["clone", "--quiet", "--no-tags", source, base], { stdio: "inherit" });
  execFileSync("git", ["-C", base, "checkout", "--quiet", "-B", "main", sha], { stdio: "inherit" });
  execFileSync("git", ["-C", base, "remote", "set-url", "origin", "git@github.com:lmdevv/lar.git"]);
  installBase(base, workspace);

  return base;
};

/** What a stopped run says when the plan's limit or the sign-in ended it, so the rest cannot run either. */
export const cannotContinue = /limit|credential|authenticat|log ?in/iu;

export const quiet = { signedIn: false, timeoutMs: 60_000, memoryMax: "2G" };

/** Copies the tooling's tracked and new files; an unpacked ref has no git folder, so all of it. */
const copyTooling = `cd "$1"
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git ls-files -z --cached --others --exclude-standard -- "\${@:3}" | tar --null --ignore-failed-read -cf - -T - 2>/dev/null | tar -x -C "$2"
else
  cp -a "\${@:3}" "$2"
fi`;

const write = (folder: string, files: Readonly<Record<string, string>>): void => {
  mkdirSync(folder, { recursive: true });

  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), body, { mode: body.startsWith("#!") ? 0o755 : 0o644 });
  }
};

/**
 * Puts the tooling and the case's files in the cell and commits them, so the agent starts clean.
 * Returns the commit the agent starts from.
 */
export const prepareWorkspace = async (
  cell: Cell,
  setup: Setup,
  source: string,
  test: Pick<Case, "files" | "setup">,
): Promise<string> => {
  const seed = join(cell.root, "tmp/.seed");
  mkdirSync(seed, { recursive: true });
  const present = tooling.filter((path) => existsSync(join(source, path)));
  execFileSync("bash", ["-c", copyTooling, "bash", source, seed, ...present]);
  write(seed, test.files ?? {});

  const script = `set -e
git checkout -q -B worktrees/work
rm -rf ${tooling.join(" ")}
cp -a /tmp/.seed/. . && git add -A && git commit -q --no-verify --amend --no-edit --date=now
${test.setup ?? ""}
rm -rf /tmp/.seed
git rev-parse HEAD`;

  const ran = await runIn(cell, setup, { ...quiet, argv: ["bash", "-c", script] });

  if (ran.code !== 0) throw new Error(`setup failed: ${ran.stderr.slice(-800)}`);

  return ran.stdout.trim().split("\n").at(-1) ?? "";
};

const availableMemoryGb = (): number =>
  Number(/MemAvailable:\s+(\d+)/u.exec(readFileSync("/proc/meminfo", "utf8"))?.[1] ?? 0) /
  1_048_576;

/** Waits for free memory, since other work shares this machine. */
export const waitForMemory = async (gigabytes: number): Promise<void> => {
  if (availableMemoryGb() >= gigabytes) return;

  await new Promise((resume) => setTimeout(resume, 3000));
  await waitForMemory(gigabytes);
};
