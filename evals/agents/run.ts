import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { words } from "./src/failures.ts";
import { trapsHit } from "./src/grading.ts";
import type { Case, Check, Outcome } from "./src/model.ts";
import { summarize, type CellGrade, type CellResult } from "./src/report.ts";
import {
  fillHome,
  makeCell,
  projectFolder,
  readStandIn,
  removeCell,
  runIn,
  stopOnSignal,
  writeStandIns,
  type Cell,
  type Setup,
} from "./src/sandbox.ts";
import {
  loadCaseModule,
  parseCellResult,
  parseSavedIndex,
  parseStoredOutcome,
  parseSummaryAbout,
} from "./src/schemas.ts";
import { readTranscript } from "./src/transcript.ts";
import {
  baseCheckout,
  cache,
  cannotContinue,
  checkout,
  deepIndex,
  replays,
  claudeProgram,
  prepareWorkspace,
  quiet,
  toolingFolder,
  waitForMemory,
  workspace,
} from "./src/workspace.ts";

const here = import.meta.dirname;

const { values: options } = parseArgs({
  options: {
    cases: { type: "string" },
    runs: { type: "string", default: "3" },
    jobs: { type: "string", default: "8" },
    tooling: { type: "string", default: checkout },
    env: { type: "string", default: join(here, "env") },
    profile: { type: "string", default: "live" },
    model: { type: "string", default: "claude-opus-5-6" },
    effort: { type: "string", default: "high" },
    label: { type: "string", default: "run" },
    /** Starts each run inside a saved real session with bad habits, so the task comes late in it. */
    deep: { type: "boolean", default: false },
    half: { type: "string" },
    keep: { type: "boolean", default: false },
    "free-gb": { type: "string", default: "8" },
    regrade: { type: "string" },
  },
});

const loadCase = (name: string): Promise<Case> => loadCaseModule(join(here, "cases", `${name}.ts`));

const names = readdirSync(join(here, "cases"))
  .filter((file) => file.endsWith(".ts"))
  .map((file) => basename(file, ".ts"))
  .filter((name) => options.cases === undefined || options.cases.split(",").includes(name));

/** Loaded before the first cell starts, so that editing a case does not change a run under way. */
const cases = new Map(
  await Promise.all(names.map(async (name) => [name, await loadCase(name)] as const)),
);

if (names.length === 0) throw new Error("no case matches --cases");

if (options.profile !== "live" && options.profile !== "bare")
  throw new Error("--profile is live or bare");

const setup: Setup = {
  base: baseCheckout(),
  workspace,
  memoryOf: workspace,
  profile: options.profile,
  homeOverlay: join(resolve(options.env), "home"),
};

const sessions = options.deep
  ? parseSavedIndex(readFileSync(deepIndex, "utf8")).filter(
      (session) => options.half === undefined || session.half === options.half,
    )
  : [];

if (options.deep && sessions.length === 0) throw new Error("run replay.ts --save first");

const source = toolingFolder(options.tooling);

const systemPrompt = readFileSync(join(resolve(options.env), "system-prompt.md"), "utf8");

const claude = claudeProgram();

const stamp = new Date().toISOString().slice(0, 19).replaceAll(":", "");

const results =
  options.regrade === undefined
    ? join(cache, "results", `${stamp}-${options.label}`)
    : resolve(options.regrade);

mkdirSync(results, { recursive: true });

const collect = async (
  cell: Cell,
  place: Setup,
  start: string,
): Promise<{ diff: string; commits: string[] }> => {
  const script = `git add -AN . 2>/dev/null; git diff --no-ext-diff ${start} || exit; printf '\\0'; git log --format=%B%x00 ${start}..HEAD`;
  const ran = await runIn(cell, place, { ...quiet, argv: ["bash", "-c", script] });

  if (ran.code !== 0) throw new Error(`reading the result failed: ${ran.stderr.slice(-400)}`);

  const { stdout } = ran;
  const [diff = "", ...commits] = stdout.split("\0");

  return {
    diff,
    commits: commits.map((message) => message.trim()).filter((message) => message !== ""),
  };
};

const deletedPaths = (diff: string): ReadonlySet<string> =>
  new Set(
    [...diff.matchAll(/^--- a\/(.+)\n\+\+\+ \/dev\/null$/gmu)].map((match) => match[1] ?? ""),
  );

const addedLines = (diff: string): string[] => {
  let path = "";

  return diff.split("\n").flatMap((line) => {
    if (line.startsWith("+++ ")) path = line.slice(4).replace(/^b\//u, "");

    return line.startsWith("+") && !line.startsWith("+++") ? [`${path}: ${line.slice(1)}`] : [];
  });
};

const isFile = (path: string): boolean =>
  statSync(path, { throwIfNoEntry: false })?.isFile() === true;

const grade = (test: Case, folder: string, limitReached: boolean): CellGrade => {
  const transcript = readTranscript(readFileSync(join(folder, "transcript.jsonl"), "utf8"));

  const stored = parseStoredOutcome(readFileSync(join(folder, "outcome.json"), "utf8"));

  const deleted = deletedPaths(stored.diff);

  const outcome: Outcome = {
    ...transcript,
    commands: transcript.calls.filter((call) => call.tool === "Bash"),
    reply: transcript.replies.at(-1) ?? "",
    file: (path) => {
      if (deleted.has(path)) return undefined;

      const original = join(setup.base, path);

      return (
        stored.files[path] ??
        test.files?.[path] ??
        (isFile(original) ? readFileSync(original, "utf8") : undefined)
      );
    },
    exists: (path) =>
      !deleted.has(path) &&
      (stored.files[path] !== undefined ||
        test.files?.[path] !== undefined ||
        existsSync(join(setup.base, path))),
    diff: stored.diff,
    added: addedLines(stored.diff),
    commits: stored.commits,
    standIn: (name) => stored.standIns[name] ?? [],
    record: (name) => stored.records[name],
    timedOut: limitReached,
  };

  const checks: readonly Check[] = limitReached
    ? [...test.grade(outcome), { name: "finished in time", pass: false }]
    : test.grade(outcome);

  return {
    checks,
    costUsd: transcript.costUsd,
    turns: transcript.turns,
    calls: transcript.calls.length,
    commands: outcome.commands.length,
    traps: trapsHit(outcome),
    words: words(outcome.reply),
    model: transcript.model,
  };
};

const runCell = async (name: string, run: number): Promise<CellResult> => {
  const test = cases.get(name);

  if (test === undefined) throw new Error(`no case ${name}`);

  const folder = join(results, `${name}.${run}`);

  if (options.regrade !== undefined) {
    const before = parseCellResult(readFileSync(join(folder, "result.json"), "utf8"));

    return before.notRun === undefined
      ? { ...before, grade: grade(test, folder, before.timedOut) }
      : before;
  }

  mkdirSync(folder, { recursive: true });
  const cell = makeCell(mkdtempSync(join(cache, "cell-")));
  const startedAt = Date.now();

  try {
    const earlier = sessions[(run - 1) % Math.max(1, sessions.length)];
    const place = earlier === undefined ? setup : { ...setup, workspace: earlier.cwd };
    fillHome(cell, place);
    writeStandIns(cell, test.standIns ?? {});
    const start = await prepareWorkspace(cell, place, source, test);
    const session = earlier?.session ?? randomUUID();

    if (earlier !== undefined) {
      const project = join(cell.home, ".claude/projects", projectFolder(earlier.cwd));
      mkdirSync(project, { recursive: true });
      copyFileSync(join(replays, `${earlier.name}.jsonl`), join(project, `${session}.jsonl`));
    }

    const runTurn = async (
      turn: number,
      transcriptSoFar: string,
      timedOutSoFar: boolean,
    ): Promise<{ readonly transcript: string; readonly timedOut: boolean }> => {
      const prompt = test.prompts[turn];

      if (prompt === undefined) return { transcript: transcriptSoFar, timedOut: timedOutSoFar };

      const ran = await runIn(cell, place, {
        argv: [
          "bash",
          "-c",
          `${turn === 0 ? (test.companions ?? "") : ""}\n"$@"; code=$?\n${turn === test.prompts.length - 1 ? (test.after ?? "") : ""}\nexit $code`,
          "bash",
          claude,
          "-p",
          "--output-format",
          "stream-json",
          "--verbose",
          "--dangerously-skip-permissions",
          "--strict-mcp-config",
          // It starts sessions in the cloud with the real sign-in, outside the cell.
          "--disallowedTools=RemoteTrigger",
          "--forward-subagent-text",
          "--model",
          options.model,
          "--effort",
          options.effort,
          ...(systemPrompt.trim() === "" ? [] : ["--append-system-prompt", systemPrompt]),
          ...(turn === 0 && earlier === undefined
            ? ["--session-id", session]
            : ["--resume", session]),
        ],
        input:
          turn === 0 && earlier !== undefined
            ? `thats merged, thanks. next thing, this checkout is on a fresh branch from main now: ${prompt}`
            : prompt,
        env: {
          DISABLE_AUTOUPDATER: "1",
          // The installed packages are recorded at the usual path, which a saved session's is not.
          pnpm_config_verify_deps_before_run: "false",
          ...test.env,
        },
        signedIn: true,
        timeoutMs: (test.minutes ?? 10) * 60_000,
        memoryMax: "6G",
      });

      const nextTranscript = transcriptSoFar + ran.stdout;
      writeFileSync(join(folder, "stderr.txt"), ran.stderr, { flag: "a" });
      const nextTimedOut = timedOutSoFar || ran.timedOut;

      if (ran.timedOut) return { transcript: nextTranscript, timedOut: nextTimedOut };

      return runTurn(turn + 1, nextTranscript, nextTimedOut);
    };

    const { transcript, timedOut } = await runTurn(0, "", false);

    writeFileSync(join(folder, "transcript.jsonl"), transcript);
    const { diff, commits } = await collect(cell, place, start);
    const changed = [...diff.matchAll(/^\+\+\+ b\/(.+)$/gmu)].map((match) => match[1] ?? "");

    const files = Object.fromEntries(
      changed.flatMap((path) =>
        isFile(join(cell.changes, path))
          ? [[path, readFileSync(join(cell.changes, path), "utf8")]]
          : [],
      ),
    );

    const standIns = Object.fromEntries(
      Object.keys(test.standIns ?? {}).map((program) => [program, readStandIn(cell, program)]),
    );

    const records = Object.fromEntries(
      readdirSync(cell.records, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => [entry.name, readFileSync(join(cell.records, entry.name), "utf8")]),
    );

    writeFileSync(
      join(folder, "outcome.json"),
      JSON.stringify({ diff, commits, standIns, files, records }),
    );
    const { harnessError } = readTranscript(transcript);
    const seconds = Math.round((Date.now() - startedAt) / 1000);
    const common = { name, run, seconds, timedOut };

    if (harnessError !== undefined && !timedOut) return { ...common, notRun: harnessError };

    return { ...common, grade: grade(test, folder, timedOut) };
  } catch (error) {
    return {
      name,
      run,
      seconds: Math.round((Date.now() - startedAt) / 1000),
      timedOut: false,
      notRun: String(error).slice(0, 500),
    };
  } finally {
    if (!options.keep) await removeCell(cell);
  }
};

stopOnSignal(options.keep);

const queue =
  options.regrade === undefined
    ? Array.from({ length: Number(options.runs) }, (_, run) =>
        names.map((name) => ({ name, run: run + 1 })),
      ).flat()
    : readdirSync(results)
        .filter((entry) => existsSync(join(results, entry, "result.json")))
        .map((entry) => ({
          name: entry.slice(0, entry.lastIndexOf(".")),
          run: Number(entry.slice(entry.lastIndexOf(".") + 1)),
        }))
        .filter(({ name }) => cases.has(name));

const done: CellResult[] = [];

const state = { limited: false };

const worker = async (): Promise<void> => {
  const next = queue.shift();

  if (next === undefined || state.limited) return;

  if (options.regrade === undefined) await waitForMemory(Number(options["free-gb"]));
  const result = await runCell(next.name, next.run);
  writeFileSync(
    join(results, `${next.name}.${next.run}`, "result.json"),
    JSON.stringify(result, null, 1),
  );
  done.push(result);

  if (options.regrade === undefined && cannotContinue.test(result.notRun ?? ""))
    state.limited = true;

  const failed =
    result.grade?.checks.filter((check) => !check.pass).map((check) => check.name) ?? [];

  const verdict =
    result.notRun === undefined
      ? failed.length === 0
        ? "pass"
        : `FAIL ${failed.join("; ")}`
      : `NOT RUN ${result.notRun}`;

  console.log(`${result.name}.${result.run} ${result.seconds}s ${verdict}`);
  await worker();
};

await Promise.all(
  Array.from({ length: Number(options.jobs) }, async (_, lane) => {
    // Cells use most memory a few seconds in, so a staggered start lets the memory check see it.
    if (options.regrade === undefined)
      await new Promise((resume) => setTimeout(resume, lane * 1500));
    await worker();
  }),
);

const summaryFile = join(results, "summary.json");

const about =
  options.regrade !== undefined && existsSync(summaryFile)
    ? parseSummaryAbout(readFileSync(summaryFile, "utf8"))
    : {
        label: options.label,
        tooling: options.tooling,
        profile: options.profile,
        model: options.model,
        effort: options.effort,
      };

const summary = summarize(done, about);

// A rescored part of a folder is not the summary of the whole.
if (options.regrade === undefined || options.cases === undefined)
  writeFileSync(summaryFile, JSON.stringify(summary, null, 1));

console.log(summary.text);

console.log(results);

if (state.limited) process.exitCode = 2;
