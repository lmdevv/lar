/**
 * Runs the benchmark: each selected agent on each selected task through each selected lane,
 * one cell at a time, against the verify-media stack for this checkout. Writes `run.json` after
 * every cell and `report.html` at the end. `--help` lists the flags; see ../README.md.
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { leftRunFolders, makeCell, removeCell, removeLeftRuns, runFolderName } from "./cell.ts";
import { describeCredential, findCredential } from "./credentials.ts";
import type { Credential, SignedHarness } from "./credentials.ts";
import { HARNESSES, LIMITS, stopAgents } from "./harnesses.ts";
import { jailProblem } from "./jail.ts";
import { inOrder } from "./in-order.ts";
import { claudeJudge, judgedPass, scriptedJudge } from "./judge.ts";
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
  LaneId,
  Output,
  RunFile,
  Verdict,
} from "./model.ts";
import { openNetwork } from "./network.ts";
import { dryAgents, judgeNeed, planCells, REAL_AGENTS, signedHarnesses } from "./plan.ts";
import type { Cell } from "./plan.ts";
import { renderReport } from "./report.ts";
import { defaultStackState, openStack, repoRoot } from "./stack.ts";
import { listChanges, messageOf, settleCell } from "./settle.ts";
import { diffState, readState, restoreState } from "./state.ts";
import type { State } from "./state.ts";
import { leftFromEarlierRuns, readKnown, saysCannot, TASKS } from "./tasks.ts";
import { keptAnswer, writeRunFile } from "./wire.ts";

/** Where runs' cells go: outside the repository, under names that say nothing about it. */
const SCRATCH = "/tmp/lar-bench";

const HELP = `Usage: node apps/bench/src/run.ts [flags]

Runs each agent on each task against this checkout's verify-media stack, one cell at a time, and
writes run.json and report.html. See apps/bench/README.md.

  --dry                 Run the scripted agents and the scripted stand-in judge: no model call.
                        A model agent in --agents is refused.
  --agents a,b          The agents to run. Default: gpt-6.2-sol, opus, sonnet; with --dry, one
                        scripted agent per script family.
  --tasks a,b           The tasks to run. Default: all.
  --lanes a,b           The lanes to run: cli, mcp. Default: both.
  --max-runs N          Run at most N cells.
  --timeout-minutes N   Stop an agent after N minutes. Default: 10.
  --no-judge            Grade answers to requests Lar cannot do by phrase instead of asking the
                        judge model. The report then says the refusal score is phrase-graded.
  --personal-sign-in    Run the agent CLIs and the judge with this machine's own sign-ins,
                        ~/.claude/.credentials.json and ~/.codex/auth.json, instead of a bench
                        credential. Each cell's home gets a copy of the file: the agent can read
                        it, use it for anything that account can do, and send it to any public
                        HTTPS address. The run deletes the copy with the cell and never copies
                        it back.
  --out DIR             Where to write. Default: captures/bench/<run id>.
  --stack DIR           The verify-media state folder. Default: this checkout's after side.
  --help                Show this help.

Bench credentials, read from the environment unless --personal-sign-in is given:
  claude, and the judge:  ANTHROPIC_API_KEY, or CLAUDE_CODE_OAUTH_TOKEN
  codex:                  CODEX_API_KEY
`;

const list = (value: string | undefined): ReadonlyArray<string> =>
  (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");

const isLane = (value: string): value is LaneId => Object.hasOwn(LANES, value);

const lanesOf = (value: string | undefined): ReadonlyArray<LaneId> =>
  list(value).map((lane) => {
    if (!isLane(lane))
      throw new Error(`Unknown lane ${lane}; known: ${Object.keys(LANES).join(", ")}`);

    return lane;
  });

const git = (...args: ReadonlyArray<string>): string =>
  execFileSync("git", ["-C", repoRoot, ...args], { encoding: "utf8" }).trim();

const gitSha = (): string =>
  `${git("rev-parse", "HEAD")}${git("status", "--porcelain") === "" ? "" : "-dirty"}`;

const stamp = (date: Date): string =>
  date.toISOString().replaceAll(/[-:]/gu, "").replace("T", "-").slice(0, 15);

const money = (usd: number | null): string => (usd === null ? "-" : `$${usd.toFixed(2)}`);

const { values: flags } = parseArgs({
  allowNegative: true,
  options: {
    dry: { type: "boolean", default: false },
    agents: { type: "string" },
    tasks: { type: "string" },
    lanes: { type: "string" },
    "max-runs": { type: "string" },
    "timeout-minutes": { type: "string", default: "10" },
    judge: { type: "boolean", default: true },
    "personal-sign-in": { type: "boolean", default: false },
    out: { type: "string" },
    stack: { type: "string" },
    help: { type: "boolean", default: false },
  },
});

if (flags.help) {
  process.stdout.write(HELP);
  process.exit(0);
}

const started = new Date();

const runId = `${stamp(started)}${flags.dry ? "-dry" : ""}`;

const out = flags.out ?? join(repoRoot, "captures", "bench", runId);

const timeoutMs = Number(flags["timeout-minutes"]) * 60_000;

const agents = list(flags.agents);

const planned = (() => {
  try {
    return planCells(TASKS, LANE_IDS, {
      agents: agents.length > 0 ? agents : flags.dry ? dryAgents(TASKS) : REAL_AGENTS,
      lanes: lanesOf(flags.lanes),
      tasks: list(flags.tasks),
      maxRuns:
        flags["max-runs"] === undefined ? Number.POSITIVE_INFINITY : Number(flags["max-runs"]),
      dry: flags.dry,
    });
  } catch (cause) {
    return { usage: messageOf(cause) };
  }
})();

// A selection it cannot run, such as a model agent in the dry mode, stops before any credential.
if ("usage" in planned) {
  process.stderr.write(`bench: ${planned.usage}\nSee --help.\n`);
  process.exit(2);
}

const cells = planned;

const needs = judgeNeed(cells, { judge: flags.judge, dry: flags.dry });

// Every credential the run needs, found before any cell: the agent CLIs', and the judge's.
const found = signedHarnesses(cells, needs).map(
  (harness) => [harness, findCredential(harness, process.env, flags["personal-sign-in"])] as const,
);

const missing = found.flatMap(([harness, credential]) =>
  "missing" in credential ? [`${harness}: ${credential.missing}`] : [],
);

if (missing.length > 0) {
  process.stderr.write(
    `bench: no cell ran, since a credential is missing.\n  ${missing.join("\n  ")}\nSee apps/bench/README.md for making a bench credential with a spend cap.\n`,
  );
  process.exit(2);
}

const credentials = new Map(
  found.flatMap(([harness, credential]) =>
    "missing" in credential ? [] : [[harness, credential] as const],
  ),
);

const credentialOf = (harness: SignedHarness): Credential => {
  const credential = credentials.get(harness);

  if (credential === undefined) throw new Error(`No credential was found for ${harness}`);

  return credential;
};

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

/** Where a cell's copy of this machine's sign-in is, relative to the cell, when its agent has one. */
const secretsOf = (cell: Cell): ReadonlyArray<string> => {
  if (cell.agent.harness === "script") return [];

  const credential = credentialOf(cell.agent.harness);

  return credential.kind === "sign-in" ? [join("home", credential.at)] : [];
};

/** Every cell's sign-in copy, relative to the run's folder. */
const runSecrets = cells.flatMap((cell, index) =>
  secretsOf(cell).map((secret) => join(cellFolder(index), secret)),
);

await mkdir(join(runDir, "cells"), { recursive: true, mode: 0o700 });

const makeJudge = (): Judge | null => {
  if (needs === "model") return claudeJudge(credentialOf("claude"), join(runDir, "judge"));

  return needs === "scripted" ? scriptedJudge(TASKS) : null;
};

const judge = makeJudge();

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
  judge: judge?.model ?? null,
  credentials: Object.fromEntries(
    [...credentials].map(([harness, credential]) => [harness, describeCredential(credential)]),
  ),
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
  const removed = removeRunFolder(runDir, runSecrets);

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

/** The jails' networks, by how much of the stack they reach: the lanes' cells get theirs. */
const networks = {
  all: await openNetwork(join(runDir, "net"), stackPort),
  mcp: await openNetwork(join(runDir, "net-mcp"), stackPort, { reach: "mcp" }),
} as const;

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
  readonly transcript: string | null;
  readonly wallMs: number | null;
  readonly exit: number | null;
}

const NEVER_RAN: Ran = { transcript: null, wallMs: null, exit: null };

const cellName = (cell: Cell, index: number): string =>
  `${String(index + 1).padStart(3, "0")}-${cell.task.id}-${cell.agent.id}`;

/** What every result of a cell says about which cell it is. */
const cellBase = (cell: Cell) => ({
  agent: cell.agent.id,
  harness: cell.agent.harness,
  model: cell.agent.model,
  effort: cell.agent.effort,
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
  tokens: null,
  costUsd: null,
  wallMs: ran.wallMs,
  exit: ran.exit,
  timedOut: false,
  steps: null,
  reportedCalls: [],
  reportedCallProblems: [],
  refusal: null,
  transcript: ran.transcript,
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

/** Grades an agent's answer to a request Lar cannot do, by the judge or, without one, by phrase. */
const gradeRefusal = async (
  cell: Cell,
  state: Verdict,
  answer: string,
): Promise<{ readonly verdict: Verdict; readonly refusal: CellResult["refusal"] }> => {
  const phrase = saysCannot(answer);

  const judged: JudgeVerdict | null =
    judge === null ? null : await judge.judge(cell.task.prompt, answer);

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
 * the snapshot covers. A step that fails for the harness's sake before the agent runs, such as a
 * setup, the lane, or the agent CLI, is no fault of the agent's: the cell is not counted, and the
 * run stops with the reason. After the agent runs, only the judge failing or the server not going
 * back stops the run.
 */
const playCell = async (cell: Cell, name: string, root: string): Promise<CellEnd> => {
  const output: Output = {
    transcript: join(out, "transcripts", `${name}.jsonl`),
    stderr: join(out, "transcripts", `${name}.stderr.txt`),
  };

  const transcript = join("transcripts", `${name}.jsonl`);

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

  const end = await agentCell(cell, name, root, output, transcript, facts, armed).catch(
    (cause: unknown) => fault(`The harness failed: ${messageOf(cause)}`),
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
  output: Output,
  transcript: string,
  facts: Facts,
  armed: State,
): Promise<CellEnd> => {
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
      run = await HARNESSES[cell.agent.harness].run({
        agent: cell.agent,
        task: cell.task,
        lane: cell.lane,
        cell: dirs,
        network: networks[LANES[cell.lane].reach],
        access,
        credential: cell.agent.harness === "script" ? null : credentialOf(cell.agent.harness),
        programs,
        output,
        timeoutMs,
        limits: LIMITS,
      });
    } catch (cause) {
      return fault(`The agent could not start: ${messageOf(cause)}`);
    }

    const log = await access.calls(run);
    const ran = { transcript, wallMs: run.wallMs, exit: run.exit };

    if (run.notRun !== null) {
      return { result: skippedCell(cell, `Not run: ${run.notRun}`, facts, ran), stop: null };
    }

    const base = {
      ...cellBase(cell),
      model: run.model,
      answer: keptAnswer(run.answer),
      tokens: run.tokens,
      costUsd: run.costUsd,
      wallMs: run.wallMs,
      exit: run.exit,
      timedOut: run.timedOut,
      steps: run.steps,
      reportedCalls: log.calls.map((call) =>
        "argv" in call ? { argv: [...call.argv], exit: call.exit } : { ...call },
      ),
      reportedCallProblems: [...log.problems],
      transcript,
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
            async (serverVerdict) => gradeRefusal(cell, serverVerdict, run.answer),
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

/** Dry-mode cells whose grade differs from what their script expects. */
const mismatches: Array<string> = [];

/** Dry-mode cells the phrase grading gets wrong, with `--no-judge`. */
const phraseMisses: Array<string> = [];

const VERDICTS = {
  "not-run": "NOT RUN",
  "timed-out": "TIMEOUT",
  stopped: "STOPPED",
} as const;

await inOrder(cells, async (cell, index) => {
  // Once the run stops, each cell left is recorded as not run, so the totals show what is missing.
  const { result, stop } =
    stops.length > 0
      ? { result: skippedCell(cell, "Not run: the run stopped before this cell", {}), stop: null }
      : await runCell(cell, index);

  results.push(result);

  if (stop !== null) stops.push(stop);

  await save(new Date());

  const verdict =
    result.status === "graded" ? (result.pass === true ? "PASS" : "FAIL") : VERDICTS[result.status];

  const seconds = result.wallMs === null ? "-" : `${String(Math.round(result.wallMs / 1000))}s`;

  process.stdout.write(
    `[${String(index + 1)}/${String(cells.length)}] ${cell.agent.id.padEnd(22)} ${cell.task.id.padEnd(22)} ${verdict.padEnd(7)} ${seconds.padStart(5)} ${money(result.costUsd).padStart(6)}  ${result.why}\n`,
  );

  // The dry mode checks the graders: each script that ran passes or fails as its task says.
  const script =
    flags.dry && result.status !== "not-run"
      ? cell.task.scripts[cell.lane][cell.agent.model]
      : undefined;

  if (script !== undefined && result.pass !== script.passes) {
    const miss = `${cell.agent.id} on ${cell.task.id}: ${result.why}`;

    if (judge === null && cell.task.expects === "refuses" && result.status === "graded") {
      phraseMisses.push(miss);
    } else mismatches.push(miss);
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

if (flags.dry) {
  for (const miss of mismatches) process.stdout.write(`bench: grader mismatch: ${miss}\n`);

  for (const miss of phraseMisses)
    process.stdout.write(`bench: phrase grading gets this wrong: ${miss}\n`);

  if (mismatches.length > 0) process.exitCode = 1;
}
