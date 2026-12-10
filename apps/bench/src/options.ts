/** The benchmark's command line: its flags, read into what a run is asked to do, or a usage error. */
import { parseArgs } from "node:util";

import { LANES } from "./lanes.ts";
import type { LaneId } from "./model.ts";

/** What `--help` prints. */
export const HELP = `Usage: node apps/bench/src/run.ts --agent FILE [--agent FILE ...] [--judge FILE] [flags]
       node apps/bench/src/run.ts --dry [--scripts a,b] [flags]

Runs each agent on each task against this checkout's verify-media stack, one cell at a time, and
writes run.json and report.html. See apps/bench/README.md.

  --agent FILE          An agent file: the command to run as an agent, and what it needs. Repeat
                        for more agents. apps/bench/agents/ holds examples.
  --judge FILE          An agent file for the judge of answers to requests Lar cannot do. Without
                        one, those answers are graded by phrase, and the report says so.
  --dry                 Run the scripted agents and the scripted stand-in judge instead: no agent
                        file, and nothing but the tasks' scripts runs.
  --scripts a,b         With --dry, the script families to run. Default: every family that does
                        not stop the run.
  --tasks a,b           The tasks to run. Default: all.
  --lanes a,b           The lanes to run: cli, mcp. Default: both.
  --max-runs N          Run at most N cells.
  --timeout-minutes N   Stop an agent after N minutes. Default: 10.
  --out DIR             Where to write. Default: captures/bench/<run id>.
  --stack DIR           The verify-media state folder. Default: this checkout's after side.
  --help                Show this help.
`;

/** What a run is asked to do. */
export interface Flags {
  readonly help: boolean;
  readonly dry: boolean;
  /** Agent files, in the order given. */
  readonly agents: ReadonlyArray<string>;
  readonly judge: string | null;
  /** The dry mode's script families; empty for the default ones. */
  readonly scripts: ReadonlyArray<string>;
  /** Task ids; empty for every task. */
  readonly tasks: ReadonlyArray<string>;
  /** Lanes; empty for every lane. */
  readonly lanes: ReadonlyArray<LaneId>;
  readonly maxRuns: number;
  readonly timeoutMs: number;
  readonly out: string | null;
  readonly stack: string | null;
}

/** A command line the run refuses, and why. */
interface Usage {
  readonly usage: string;
}

const list = (value: string | undefined): ReadonlyArray<string> =>
  (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");

const isLane = (value: string): value is LaneId => Object.hasOwn(LANES, value);

/** A positive number a flag gives, or null when it gives something else. */
const positive = (value: string, integer: boolean): number | null => {
  const number = Number(value);

  return number > 0 && (!integer || Number.isInteger(number)) ? number : null;
};

const OPTIONS = {
  agent: { type: "string", multiple: true },
  judge: { type: "string" },
  dry: { type: "boolean", default: false },
  scripts: { type: "string" },
  tasks: { type: "string" },
  lanes: { type: "string" },
  "max-runs": { type: "string" },
  "timeout-minutes": { type: "string", default: "10" },
  out: { type: "string" },
  stack: { type: "string" },
  help: { type: "boolean", default: false },
} as const;

/** The flags as `parseArgs` reads them; it throws on a flag it does not know. */
const readArgs = (argv: ReadonlyArray<string>) =>
  parseArgs({ args: [...argv], options: OPTIONS }).values;

/** Reads `argv`, the flags after the script's name, into what the run is asked to do. */
export const parseFlags = (argv: ReadonlyArray<string>): Flags | Usage => {
  const read = (() => {
    try {
      return { values: readArgs(argv) };
    } catch (cause) {
      return { usage: cause instanceof Error ? cause.message : String(cause) };
    }
  })();

  if (read.usage !== undefined) return { usage: read.usage };

  const { values } = read;
  const agents = values.agent ?? [];
  const scripts = list(values.scripts);
  const lanes = list(values.lanes);
  const unknownLane = lanes.find((lane) => !isLane(lane));
  const maxRuns = values["max-runs"] === undefined ? null : positive(values["max-runs"], true);
  const minutes = positive(values["timeout-minutes"], false);

  // Each way the flags do not fit together, in the order the run names them; the first is said.
  const problems: ReadonlyArray<string | null> = [
    values.dry && agents.length > 0 ? "--dry runs scripted agents only, not an agent file" : null,
    values.dry && values.judge !== undefined
      ? "--dry judges with the scripted stand-in, not a judge file"
      : null,
    !values.dry && scripts.length > 0
      ? "--scripts picks the dry mode's script families: give it with --dry"
      : null,
    !values.dry && agents.length === 0
      ? "A real run needs --agent FILE, an agent file; apps/bench/agents/ holds examples. To check the graders without one, run --dry"
      : null,
    unknownLane === undefined
      ? null
      : `Unknown lane ${unknownLane}; known: ${Object.keys(LANES).join(", ")}`,
    values["max-runs"] !== undefined && maxRuns === null
      ? `--max-runs takes a whole number above 0, not ${values["max-runs"]}`
      : null,
    minutes === null
      ? `--timeout-minutes takes a number above 0, not ${values["timeout-minutes"]}`
      : null,
  ];

  const problem = values.help ? undefined : problems.find((each) => each !== null);

  if (problem !== undefined) return { usage: problem };

  return {
    help: values.help,
    dry: values.dry,
    agents,
    judge: values.judge ?? null,
    scripts,
    tasks: list(values.tasks),
    lanes: lanes.filter((lane) => isLane(lane)),
    maxRuns: maxRuns ?? Number.POSITIVE_INFINITY,
    timeoutMs: (minutes ?? 10) * 60_000,
    out: values.out ?? null,
    stack: values.stack ?? null,
  };
};
