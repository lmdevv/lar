/**
 * Which cells a run grades: the agents, lanes, and tasks it was asked for, in a stable order, and
 * what each cell's agent runs. An agent is an agent file, whose command runs in every cell, or a
 * dry-mode script family, whose command is each task's script of that family in the cell's lane.
 */
import { agentRecord } from "./agent-file.ts";
import type { AgentFile } from "./agent-file.ts";
import type { Needs } from "./agents.ts";
import { LANE_IDS } from "./model.ts";
import type { AgentRecord, LaneId, Runnable, Task } from "./model.ts";

/** One column of the grid. */
export interface Agent {
  readonly name: string;
  /** What it runs for a task in a lane, or null when it has nothing to run in that cell. */
  readonly runs: (task: Task, lane: LaneId) => Runnable | null;
  /**
   * For a scripted agent, whether a correct grader passes its script for a task in a lane, which
   * the dry mode checks; null for an agent file, or a cell it has nothing to run in.
   */
  readonly scriptPasses: (task: Task, lane: LaneId) => boolean | null;
  /** What the run file records of it. */
  readonly record: AgentRecord;
}

/** What an agent file runs, with what the file needs found on this machine. */
export const fileRunnable = (file: AgentFile, needs: Needs): Runnable => ({
  name: file.name,
  command: file.command,
  programs: needs.programs,
  signIn: file.signIn,
  variables: needs.variables,
  mcpClient: false,
});

/** An agent from its file, which runs the same command in every cell. */
export const fileAgent = (file: AgentFile, needs: Needs): Agent => {
  const runnable = fileRunnable(file, needs);

  return {
    name: file.name,
    runs: () => runnable,
    scriptPasses: () => null,
    record: agentRecord(file),
  };
};

/** Every dry-mode script a task has, in each lane. */
const scriptsOf = (task: Task) => LANE_IDS.flatMap((lane) => Object.entries(task.scripts[lane]));

/** The dry-mode script families the tasks have in any lane, `right` and `wrong` first. */
const scriptFamilies = (tasks: ReadonlyArray<Task>): ReadonlyArray<string> => [
  ...new Set([
    "right",
    "wrong",
    ...tasks.flatMap((task) => scriptsOf(task).map(([family]) => family)),
  ]),
];

/**
 * The script families the dry mode runs by default: each the tasks have, but for a family whose
 * script stops the run in any lane, which runs only when named.
 */
export const dryFamilies = (tasks: ReadonlyArray<Task>): ReadonlyArray<string> =>
  scriptFamilies(tasks).filter(
    (family) =>
      !tasks.some((task) =>
        scriptsOf(task).some(([name, script]) => name === family && script.stops === true),
      ),
  );

/**
 * The scripted agent of one family: in each cell, the task's script of that family for the lane,
 * which prints what it says after what it runs, with the dry mode's MCP client among its tools.
 */
const scriptedAgent = (family: string): Agent => {
  const name = `scripted-${family}`;

  return {
    name,
    runs: (task, lane) => {
      const script = task.scripts[lane][family];

      if (script === undefined) return null;

      const says = "says" in script ? `cat <<'ANSWER'\n${script.says}\nANSWER\n` : "";

      return {
        name,
        command: `set -euo pipefail\n${script.run}\n${says}`,
        programs: [],
        signIn: [],
        variables: {},
        mcpClient: true,
      };
    },
    scriptPasses: (task, lane) => task.scripts[lane][family]?.passes ?? null,
    record: { name, programs: [], signIn: [], variables: [], command: null },
  };
};

/** The scripted agents of `families`, or of the dry mode's default families when none is named. */
export const scriptedAgents = (
  tasks: ReadonlyArray<Task>,
  families: ReadonlyArray<string>,
): ReadonlyArray<Agent> => {
  const known = scriptFamilies(tasks);
  const unknown = families.filter((family) => !known.includes(family));

  if (unknown.length > 0) {
    throw new Error(`Unknown script family: ${unknown.join(", ")}; known: ${known.join(", ")}`);
  }

  return (families.length === 0 ? dryFamilies(tasks) : families).map(scriptedAgent);
};

/** One cell to grade, with what its agent runs. */
export interface Cell {
  readonly agent: Agent;
  readonly lane: LaneId;
  readonly task: Task;
  readonly runnable: Runnable;
}

/** What to grade. An empty list of lanes or tasks means every one. */
export interface Selection {
  readonly agents: ReadonlyArray<Agent>;
  readonly lanes: ReadonlyArray<LaneId>;
  readonly tasks: ReadonlyArray<string>;
  readonly maxRuns: number;
}

/**
 * The cells of a selection, task by task with every agent beside it, so each task's agents run
 * close together in time; at most `maxRuns` of them.
 */
export const planCells = (
  tasks: ReadonlyArray<Task>,
  lanes: ReadonlyArray<LaneId>,
  selection: Selection,
): ReadonlyArray<Cell> => {
  const unknown = selection.tasks.filter((id) => !tasks.some((task) => task.id === id));

  if (unknown.length > 0) {
    throw new Error(
      `Unknown task: ${unknown.join(", ")}; known: ${tasks.map((task) => task.id).join(", ")}`,
    );
  }

  const chosen =
    selection.tasks.length === 0
      ? tasks
      : tasks.filter((task) => selection.tasks.includes(task.id));

  const ways =
    selection.lanes.length === 0 ? lanes : lanes.filter((lane) => selection.lanes.includes(lane));

  return ways
    .flatMap((lane) =>
      chosen.flatMap((task) =>
        selection.agents.flatMap((agent) => {
          const runnable = agent.runs(task, lane);

          return runnable === null ? [] : [{ agent, lane, task, runnable }];
        }),
      ),
    )
    .slice(0, selection.maxRuns);
};
