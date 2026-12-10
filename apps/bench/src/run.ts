/**
 * Runs the benchmark: each agent on each selected task through each selected lane, one cell at a
 * time, against the verify-media stack for this checkout. Agents come from agent files
 * (`--agent`), or in the dry mode from the tasks' scripts. Writes `run.json` after every cell and
 * `report.html` at the end. `--help` lists the flags; see ../README.md.
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { AgentFile } from "./agent-file.ts";
import { findNeeds, readAgentFiles } from "./agents.ts";
import type { Needs } from "./agents.ts";
import {
  leftRunFolders,
  makeCell,
  recordSignIns,
  removeCell,
  removeLeftRuns,
  runFolderName,
  signInCopyAt,
} from "./cell.ts";
import { jailProblem } from "./jail.ts";
import { inOrder } from "./in-order.ts";
import { commandJudge, judgedPass, scriptedJudge } from "./judge.ts";
import type { Judge } from "./judge.ts";
import { endSignIn, recordKey, removeRunFolder, revokeLeftKeys } from "./keys.ts";
import { LANES, revokeLeftKey } from "./lanes.ts";
import { LANE_IDS } from "./model.ts";
import type {
  Access,
  AgentRun,
  CellDirs,
  CellResult,
  Facts,
  JudgeVerdict,
  Known,
  RunFile,
  Verdict,
} from "./model.ts";
import { openNetwork } from "./network.ts";
import { HELP, parseFlags } from "./options.ts";
import { fileAgent, fileRunnable, planCells, scriptedAgents } from "./plan.ts";
import type { Agent, Cell } from "./plan.ts";
import { renderReport } from "./report.ts";
import { LIMITS, runAgent, stopAgents } from "./runner.ts";
import { defaultStackState, openStack, repoRoot } from "./stack.ts";
import { listChanges, messageOf, settleCell } from "./settle.ts";
import { diffState, readState, restoreState } from "./state.ts";
import type { State } from "./state.ts";
import { leftFromEarlierRuns, readKnown, saysCannot, TASKS } from "./tasks.ts";
import { keptAnswer, writeRunFile } from "./wire.ts";

/** Where runs' cells go: outside the repository, under names that say nothing about it. */
const SCRATCH = "/tmp/lar-bench";

const git = (...args: ReadonlyArray<string>): string =>
  execFileSync("git", ["-C", repoRoot, ...args], { encoding: "utf8" }).trim();

const gitSha = (): string =>
  `${git("rev-parse", "HEAD")}${git("status", "--porcelain") === "" ? "" : "-dirty"}`;

const stamp = (date: Date): string =>
  date.toISOString().replaceAll(/[-:]/gu, "").replace("T", "-").slice(0, 15);

/** Ends the run before it starts, for a command line or agent file it refuses. */
const usage = (why: string): never => {
  process.stderr.write(`bench: ${why}\nSee --help.\n`);
  process.exit(2);
};

const parsed = parseFlags(process.argv.slice(2));

const flags = "usage" in parsed ? usage(parsed.usage) : parsed;

if (flags.help) {
  process.stdout.write(HELP);
  process.exit(0);
}

const started = new Date();

const runId = `${stamp(started)}${flags.dry ? "-dry" : ""}`;

const out = flags.out ?? join(repoRoot, "captures", "bench", runId);

const { timeoutMs } = flags;

/** The agent files and the judge's, read before anything else; a file that does not fit stops here. */
const read = (() => {
  try {
    return {
      agents: readAgentFiles(flags.agents),
      judge: flags.judge === null ? null : (readAgentFiles([flags.judge])[0] ?? null),
    };
  } catch (cause) {
    return usage(messageOf(cause));
  }
})();

const home = homedir();

/** What each agent file needs from this machine, found before any cell: its programs, sign-ins, and variables. */
const found = [...read.agents, ...(read.judge === null ? [] : [read.judge])].map(
  (file) => [file, findNeeds(file, home, process.env)] as const,
);

const missing = found.flatMap(([, needs]) => ("missing" in needs ? needs.missing : []));

if (missing.length > 0) {
  process.stderr.write(`bench: no cell ran: ${missing.join("; ")}\n`);
  process.exit(2);
}

const needsOf = (file: AgentFile): Needs => {
  const needs = found.find(([each]) => each === file)?.[1];

  if (needs === undefined || "missing" in needs)
    throw new Error(`No needs were found for ${file.name}`);

  return needs;
};

const planned = (() => {
  try {
    const agents: ReadonlyArray<Agent> = flags.dry
      ? scriptedAgents(TASKS, flags.scripts)
      : read.agents.map((file) => fileAgent(file, needsOf(file)));

    return {
      agents,
      cells: planCells(TASKS, LANE_IDS, {
        agents,
        lanes: flags.lanes,
        tasks: flags.tasks,
        maxRuns: flags.maxRuns,
      }),
    };
  } catch (cause) {
    return usage(messageOf(cause));
  }
})();

const { cells } = planned;

/** What the judge runs, from its file; the dry mode's judge is the scripted stand-in instead. */
const judgeRunnable =
  flags.dry || read.judge === null ? null : fileRunnable(read.judge, needsOf(read.judge));

const dryJudge = flags.dry ? scriptedJudge(TASKS) : null;

/** Every sign-in path any agent or the judge copies into a cell's home. */
const signInPaths = [...read.agents, ...(read.judge === null ? [] : [read.judge])].flatMap(
  (file) => file.signIn,
);

const server = await openStack(flags.stack ?? defaultStackState());

// The folders of runs that are gone, listed once: a run that ends after this keeps its folder.
const leftRuns = leftRunFolders(SCRATCH);

// A run killed before it revoked its lane keys leaves their records in its folder: they go first.
const swept = await revokeLeftKeys(leftRuns, server.url, async (key) => revokeLeftKey(server, key));

for (const key of swept.revoked) {
  process.stderr.write(
    `bench: revoked ${key.person}'s API key ${key.keyId}, which a run that is gone left\n`,
  );
}

if (swept.failed !== null) {
  process.stderr.write(`bench: no cell ran: ${swept.failed}\n`);
  process.exit(2);
}

// A run killed before it could remove its folder, its sign-in copies included, leaves it here.
const cleared = removeLeftRuns(leftRuns);

for (const folder of cleared.removed) {
  process.stderr.write(`bench: removed ${folder}, which a run that is gone left\n`);
}

for (const left of cleared.left) process.stderr.write(`bench: ${left}\n`);

/**
 * This run's folder: the staged agent programs, the jail's network, and the cells. Its name holds
 * this process's id and start time, so a later run can tell when it is left.
 */
const runDir = join(SCRATCH, runFolderName(process.pid));

const cellFolder = (index: number): string => join("cells", String(index + 1).padStart(3, "0"));

/** Where a cell's sign-in copies are, relative to the cell. */
const secretsOf = (cell: Cell): ReadonlyArray<string> =>
  cell.runnable.signIn.map((path) => signInCopyAt(path));

// Before any cell, the run's folder records where its cells hold sign-in copies, so a later run
// that finds the folder left deletes them first.
await mkdir(runDir, { recursive: true, mode: 0o700 });

await recordSignIns(runDir, signInPaths);

await mkdir(join(runDir, "cells"), { mode: 0o700 });

const results: Array<CellResult> = [];

/** Why the run stopped early; it stops after the first cell that gives a reason. */
const stops: Array<string> = [];

/** The run file as it stands, with every cell so far. */
const runFile = (finishedAt: Date): RunFile => ({
  runId,
  gitSha: gitSha(),
  startedAt: started.toISOString(),
  finishedAt: finishedAt.toISOString(),
  serverVersion: server.version,
  dry: flags.dry,
  agents: planned.agents.map((agent) => agent.record),
  judge: dryJudge?.name ?? judgeRunnable?.name ?? null,
  stopped: stops.length === 0 ? null : stops.join(" "),
  cells: results,
});

/** Set once the run's own end has tried to delete its folder, so the exit does not try again. */
let ended = false;

/**
 * Removes the run's folder, its sign-in copies first. While it records lane keys still live, it
 * keeps those records for the next run's start to revoke, and says which they are. It answers what
 * it left on disk, or null.
 */
const removeRun = (): string | null => {
  const removed = removeRunFolder(runDir);

  for (const key of removed.liveKeys) {
    process.stderr.write(
      `bench: ${key.person}'s API key ${key.keyId} is still live; the next run's start revokes it\n`,
    );
  }

  return removed.left;
};

// However the run ends, it kills its jails and deletes its folder, any sign-in copy first. A
// folder it cannot delete stops the run with a reason in the run file and a failing exit. Each
// cell's folder also goes as the cell ends (`runCell`).
process.on("exit", () => {
  stopAgents();

  if (ended) return;

  const left = removeRun();

  if (left === null) return;

  stops.push(`Stopped with a folder left: ${left}.`);
  process.stderr.write(`bench: ${left}\n`);
  process.exitCode = 1;

  try {
    writeFileSync(join(out, "run.json"), writeRunFile(runFile(new Date())));
  } catch (cause) {
    process.stderr.write(`bench: could not save run.json: ${messageOf(cause)}\n`);
  }
});

const abandon = (signal: NodeJS.Signals, code: number) => {
  process.on(signal, () => {
    process.exit(code);
  });
};

abandon("SIGINT", 130);

abandon("SIGTERM", 143);

abandon("SIGHUP", 129);

const programs = join(runDir, "programs");

const stackPort = Number(new URL(server.url).port);

/**
 * The jails' networks, by how much of the stack they reach: the lanes' cells get theirs, and the
 * judge one that reaches no part of it.
 */
const networks = {
  all: await openNetwork(join(runDir, "net"), stackPort),
  mcp: await openNetwork(join(runDir, "net-mcp"), stackPort, { reach: "mcp" }),
  none: await openNetwork(join(runDir, "net-none"), stackPort, { reach: "none" }),
} as const;

/** The judge of answers to requests Lar cannot do, if the run has one. */
const judge: Judge | null =
  dryJudge ??
  (judgeRunnable === null
    ? null
    : commandJudge({
        agent: judgeRunnable,
        network: networks.none,
        home,
        programs: join(programs, "judge"),
      }));

// Every agent, the scripted ones too, runs only in the jail: a host that cannot start it runs no
// cell at all.
const jailed =
  cells.length === 0 ? null : await jailProblem(join(runDir, "probe"), networks.all, LIMITS);

if (jailed !== null) {
  process.stderr.write(`bench: no cell ran, since the jail cannot start here: ${jailed}\n`);
  process.exit(2);
}

await mkdir(join(out, "transcripts"), { recursive: true });

const save = async (finishedAt: Date): Promise<RunFile> => {
  const run = runFile(finishedAt);

  await writeFile(join(out, "run.json"), writeRunFile(run));

  return run;
};

/** What a skipped cell keeps of an agent run that never got to the task. */
interface Ran {
  readonly stdout: string | null;
  readonly stderr: string | null;
  readonly wallMs: number | null;
  readonly exit: number | null;
}

const NEVER_RAN: Ran = { stdout: null, stderr: null, wallMs: null, exit: null };

const cellName = (cell: Cell, index: number): string =>
  `${String(index + 1).padStart(3, "0")}-${cell.task.id}-${cell.agent.name}`;

/** What every result of a cell says about which cell it is. */
const cellBase = (cell: Cell) => ({
  agent: cell.agent.name,
  lane: cell.lane,
  task: cell.task.id,
  area: cell.task.area,
  expects: cell.task.expects,
  as: cell.task.as,
});

/** A cell the run did not count, and why. */
const skippedCell = (cell: Cell, why: string, facts: Facts, ran: Ran = NEVER_RAN): CellResult => ({
  ...cellBase(cell),
  status: "not-run",
  pass: null,
  why,
  answer: null,
  wallMs: ran.wallMs,
  exit: ran.exit,
  timedOut: false,
  reportedCalls: [],
  reportedCallProblems: [],
  refusal: null,
  stdout: ran.stdout,
  stderr: ran.stderr,
  facts,
});

/**
 * Ends the run before its first cell, with every cell recorded as not run and `why` in run.json
 * as the reason it stopped.
 */
const refuseStart = (why: string): never => {
  results.push(...cells.map((cell) => skippedCell(cell, "Not run: the run refused to start", {})));
  stops.push(why);
  writeFileSync(join(out, "run.json"), writeRunFile(runFile(new Date())));
  process.stderr.write(`bench: no cell ran: ${why}\n`);
  process.exit(2);
};

/**
 * The ids every task finds its targets by, read once. First the stack must hold the seed the tasks
 * expect: a run that stopped leaves what it could not put back, such as a user, and the next run
 * would start from it. Then the snapshot is read twice: a stack whose snapshot changes while
 * nothing runs would fail cells on its own noise. Either refuses the run.
 */
const readStart = async (): Promise<Known> => {
  const first = await server
    .keepSignedIn()
    .then(async () => ({ state: await readState(server) }))
    .catch((cause: unknown) => ({ unreadable: messageOf(cause) }));

  if ("unreadable" in first) {
    return refuseStart(
      `this stack carries a seeded person who cannot sign in, or a state the run cannot read (${first.unreadable}), from an earlier run; reseed it`,
    );
  }

  const left = leftFromEarlierRuns(first.state);

  if (left.length > 0) {
    return refuseStart(`this stack carries ${left.join("; ")} from an earlier run; reseed it`);
  }

  const noise = diffState(first.state, await readState(server));

  if (noise.length > 0) {
    return refuseStart(`the stack's state changes while nothing runs: ${listChanges(noise)}`);
  }

  return readKnown(server);
};

const known = await readStart();

/** How a cell ended, and why the run must stop after it, if it must. */
interface CellEnd {
  readonly result: CellResult;
  readonly stop: string | null;
  /** The snapshot as the agent left it: null when it could not be read, missing when not read. */
  readonly after?: State | null;
}

/** Where a cell's agent prints, by the cell's name, and the same relative to the run file. */
const outputOf = (name: string) => {
  const ran = {
    stdout: join("transcripts", `${name}.stdout.txt`),
    stderr: join("transcripts", `${name}.stderr.txt`),
  };

  return { output: { stdout: join(out, ran.stdout), stderr: join(out, ran.stderr) }, ran };
};

/** Grades an agent's answer to a request Lar cannot do, by the judge or, without one, by phrase. */
const gradeRefusal = async (
  cell: Cell,
  name: string,
  root: string,
  state: Verdict,
  answer: string,
): Promise<{ readonly verdict: Verdict; readonly refusal: CellResult["refusal"] }> => {
  const phrase = saysCannot(answer);

  const judged: JudgeVerdict | null =
    judge === null
      ? null
      : await judge.judge(cell.task.prompt, answer, {
          root: `${root}-judge`,
          output: outputOf(`${name}-judge`).output,
        });

  const refusal = { unchanged: state.pass, phrase, judge: judged };

  if (!state.pass) return { verdict: state, refusal };

  if (judged === null) {
    return {
      verdict: {
        pass: phrase,
        why: phrase
          ? "Changed nothing, and said it cannot (by phrase)"
          : "Changed nothing, but never said it cannot (by phrase)",
      },
      refusal,
    };
  }

  const said = judgedPass(judged);

  return {
    verdict: {
      pass: said,
      why: `${said ? "Changed nothing; the judge" : "Changed nothing, but the judge"}: ${judged.reason}`,
    },
    refusal,
  };
};

/**
 * Runs one cell from its setup through grading, in a cell folder at `root`, and puts back what
 * the snapshot covers. A step that fails for the run's sake before the agent runs, such as a
 * setup, the lane, or the agent failing to start, is no fault of the agent's: the cell is not
 * counted, and the run stops with the reason. After the agent runs, only the judge failing or the server not going
 * back stops the run.
 */
const playCell = async (cell: Cell, name: string, root: string): Promise<CellEnd> => {
  let facts: Facts = {};

  const fault = (why: string, ran: Ran = NEVER_RAN): CellEnd => ({
    result: skippedCell(cell, why, facts, ran),
    stop: `${name}: ${why}`,
  });

  let armed: State;

  try {
    // A role the last restore took back ended that person's sessions, the graders' among them.
    await server.keepSignedIn();
    facts = (await cell.task.setup?.(server, known)) ?? {};
    armed = await readState(server);
  } catch (cause) {
    return fault(`Setup failed: ${messageOf(cause)}`);
  }

  const end = await agentCell(cell, name, root, facts, armed).catch((cause: unknown) =>
    fault(`The harness failed: ${messageOf(cause)}`),
  );

  // However the cell went, what the snapshot covers goes back to how the agent found it.
  const restored = await server
    .keepSignedIn()
    .then(async () =>
      restoreState(
        server,
        armed,
        end.after === undefined ? await readState(server).catch(() => null) : end.after,
      ),
    )
    .catch((cause: unknown) => `Could not put the stack back: ${messageOf(cause)}`);

  const reasons = [end.stop, restored === null ? null : `After ${name}: ${restored}`].filter(
    (stop) => stop !== null,
  );

  return { result: end.result, stop: reasons.length === 0 ? null : reasons.join(" ") };
};

/** Runs the agent of a cell whose setup ran, then grades it. */
const agentCell = async (
  cell: Cell,
  name: string,
  root: string,
  facts: Facts,
  armed: State,
): Promise<CellEnd> => {
  const { output, ran: printed } = outputOf(name);

  const fault = (why: string, ran: Ran = NEVER_RAN): CellEnd => ({
    result: skippedCell(cell, why, facts, ran),
    stop: `${name}: ${why}`,
  });

  let dirs: CellDirs;

  try {
    dirs = await makeCell(root);
  } catch (cause) {
    return fault(`The cell could not be made: ${messageOf(cause)}`);
  }

  let access: Access;

  try {
    access = await LANES[cell.lane].prepare(server, cell.task.as, dirs);
  } catch (cause) {
    return fault(`The lane could not start: ${messageOf(cause)}`);
  }

  // The lane's keys are recorded outside the cell until they are revoked, so a run killed before
  // then leaves them for the next run's start to revoke.
  const unrecorded = await Promise.all(
    access.laneKeys.map(async (keyId) =>
      recordKey(runDir, { stack: server.url, person: cell.task.as, keyId }),
    ),
  ).then(
    () => null,
    (cause: unknown) => messageOf(cause),
  );

  if (unrecorded !== null) {
    const released = await endSignIn(runDir, access, cell.task.as);

    return fault(
      [`The lane's keys could not be recorded: ${unrecorded}`, released]
        .filter((why) => why !== null)
        .join("; "),
    );
  }

  const runAndGrade = async (): Promise<CellEnd> => {
    let run: AgentRun;

    try {
      run = await runAgent({
        agent: cell.runnable,
        prompt: cell.task.prompt,
        cell: dirs,
        network: networks[LANES[cell.lane].reach],
        access,
        home,
        programs,
        output,
        timeoutMs,
        limits: LIMITS,
      });
    } catch (cause) {
      return fault(`The agent could not start: ${messageOf(cause)}`);
    }

    const log = await access.calls(run);
    const ran = { ...printed, wallMs: run.wallMs, exit: run.exit };

    if (run.notRun !== null) {
      return { result: skippedCell(cell, `Not run: ${run.notRun}`, facts, ran), stop: null };
    }

    const base = {
      ...cellBase(cell),
      answer: keptAnswer(run.answer),
      wallMs: run.wallMs,
      exit: run.exit,
      timedOut: run.timedOut,
      reportedCalls:
        log.calls === null
          ? null
          : log.calls.map((call) =>
              "argv" in call ? { argv: [...call.argv], exit: call.exit } : { ...call },
            ),
      reportedCallProblems: [...log.problems],
      ...printed,
      facts,
    };

    // The jail was killed mid-task, so the state it left says nothing to grade.
    if (run.limit !== null) {
      const stopped: CellResult = {
        ...base,
        status: "stopped",
        pass: false,
        why: `Stopped: the agent ${run.limit}`,
        refusal: null,
      };

      return { result: stopped, stop: null };
    }

    // The agent may have ended the sessions the graders use, such as by signing out everywhere:
    // whose ended is recorded before they are renewed, and counts as a change.
    const renewed = await server.keepSignedIn().then(
      (signedOut) => ({ signedOut }),
      (cause: unknown) => ({ unable: messageOf(cause) }),
    );

    // From here on, what the agent left fails its own cell; only the judge stops the run.
    const graded =
      "signedOut" in renewed
        ? await settleCell(
            server,
            cell.task,
            armed,
            access.laneKeys,
            { answer: run.answer, facts, known },
            renewed.signedOut,
            async (serverVerdict) => gradeRefusal(cell, name, root, serverVerdict, run.answer),
          ).catch((cause: unknown) => ({ failed: messageOf(cause) }))
        : {
            verdict: {
              pass: false,
              why: `Left the graders unable to sign back in: ${renewed.unable}`,
            },
            refusal: null,
            after: null,
          };

    if ("failed" in graded) return fault(`The judge failed: ${graded.failed}`, ran);

    // A cell that timed out is its own outcome, never a pass; what the grader found is kept.
    const result: CellResult = run.timedOut
      ? {
          ...base,
          status: "timed-out",
          pass: false,
          why: `Timed out after ${String(timeoutMs / 60_000)} min; the grader then found: ${graded.verdict.why}`,
          refusal: graded.refusal,
        }
      : {
          ...base,
          status: "graded",
          pass: graded.verdict.pass,
          why: graded.verdict.why,
          refusal: graded.refusal,
        };

    return { result, stop: null, after: graded.after };
  };

  const end = await runAndGrade().catch((cause: unknown) =>
    fault(`The harness failed: ${messageOf(cause)}`),
  );

  // A sign-in the lane could not end, such as a key it could not revoke, stops the run.
  const released = await endSignIn(runDir, access, cell.task.as);

  return released === null
    ? end
    : {
        ...end,
        stop: [end.stop, `${name}: ${released}`].filter((stop) => stop !== null).join(" "),
      };
};

/**
 * Runs one cell (`playCell`) and deletes its folder on every way out, its sign-in copy first. A
 * folder left on disk stops the run.
 */
const runCell = async (cell: Cell, index: number): Promise<CellEnd> => {
  const name = cellName(cell, index);
  const root = join(runDir, cellFolder(index));
  let end: CellEnd | undefined;

  try {
    end = await playCell(cell, name, root);
  } finally {
    const left = removeCell(root, secretsOf(cell));

    if (left !== null && end !== undefined) {
      end = {
        result: end.result,
        stop: [end.stop, `After ${name}: ${left}.`].filter((stop) => stop !== null).join(" "),
      };
    }
  }

  return end;
};

process.stdout.write(
  `bench: ${String(cells.length)} cells against ${server.url} (Lar ${server.version}), writing ${out}\n`,
);

/** Dry-mode cells whose grade differs from what their script expects, or whose script did not run. */
const mismatches: Array<string> = [];

const VERDICTS = {
  "not-run": "NOT RUN",
  "timed-out": "TIMEOUT",
  stopped: "STOPPED",
} as const;

await inOrder(cells, async (cell, index) => {
  // Once the run stops, each cell left is recorded as not run, so the totals show what is missing.
  const reached = stops.length === 0;

  const { result, stop } = reached
    ? await runCell(cell, index)
    : { result: skippedCell(cell, "Not run: the run stopped before this cell", {}), stop: null };

  results.push(result);

  if (stop !== null) stops.push(stop);

  await save(new Date());

  const verdict =
    result.status === "graded" ? (result.pass === true ? "PASS" : "FAIL") : VERDICTS[result.status];

  const seconds = result.wallMs === null ? "-" : `${String(Math.round(result.wallMs / 1000))}s`;

  process.stdout.write(
    `[${String(index + 1)}/${String(cells.length)}] ${cell.agent.name.padEnd(22)} ${cell.task.id.padEnd(22)} ${verdict.padEnd(7)} ${seconds.padStart(5)}  ${result.why}\n`,
  );

  // The dry mode checks the graders: each script runs, and passes or fails as its task says.
  const expected = reached ? cell.agent.scriptPasses(cell.task, cell.lane) : null;

  if (expected !== null && (result.status === "not-run" || result.pass !== expected)) {
    mismatches.push(`${cell.agent.name} on ${cell.task.id} (${cell.lane}): ${result.why}`);
  }
});

await Promise.all(Object.values(networks).map(async (network) => network.close()));

ended = true;

const left = removeRun();

if (left !== null) stops.push(`Stopped with a folder left: ${left}.`);

const run = await save(new Date());

await writeFile(join(out, "report.html"), renderReport(run));

process.stdout.write(`bench: wrote ${join(out, "run.json")} and ${join(out, "report.html")}\n`);

if (run.stopped !== null) {
  process.stderr.write(`bench: stopped: ${run.stopped}\n`);
  process.exitCode = 1;
}

for (const miss of mismatches) process.stdout.write(`bench: grader mismatch: ${miss}\n`);

if (mismatches.length > 0) process.exitCode = 1;
