/** Which cells a run grades: the agents, lanes, and tasks it was asked for, in a stable order. */
import type { SignedHarness } from "./credentials.ts";
import { LANE_IDS } from "./model.ts";
import type { Agent, LaneId, Task } from "./model.ts";

/** The model agents the grid can have a column for. */
const MODEL_AGENTS: ReadonlyArray<Agent> = [
  { id: "gpt-6.2-sol", harness: "codex", model: "gpt-6.2-sol", effort: "high" },
  { id: "opus", harness: "claude", model: "opus", effort: "high" },
  { id: "sonnet", harness: "claude", model: "sonnet", effort: "high" },
];

/** The agents a real run grades by default. */
export const REAL_AGENTS = ["gpt-6.2-sol", "opus", "sonnet"];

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

/** The script agent for one family: it runs each task's script of that family. */
const scriptAgent = (family: string): Agent => ({
  id: `scripted-${family}`,
  harness: "script",
  model: family,
  effort: "",
});

/** Every agent the grid can have a column for: the models, then one script agent per family. */
const allAgents = (tasks: ReadonlyArray<Task>): ReadonlyArray<Agent> => [
  ...MODEL_AGENTS,
  ...scriptFamilies(tasks).map(scriptAgent),
];

/**
 * The agents the dry mode grades by default: one script agent per family the tasks have, but for
 * a family whose script stops the run in any lane, which runs only when asked for by name.
 */
export const dryAgents = (tasks: ReadonlyArray<Task>): ReadonlyArray<string> =>
  scriptFamilies(tasks)
    .filter(
      (family) =>
        !tasks.some((task) =>
          scriptsOf(task).some(([name, script]) => name === family && script.stops === true),
        ),
    )
    .map((family) => scriptAgent(family).id);

/** One cell to grade. */
export interface Cell {
  readonly agent: Agent;
  readonly lane: LaneId;
  readonly task: Task;
}

/** What to grade, from the command line. An empty list means every one. */
export interface Selection {
  readonly agents: ReadonlyArray<string>;
  readonly lanes: ReadonlyArray<LaneId>;
  readonly tasks: ReadonlyArray<string>;
  readonly maxRuns: number;
  /** The dry mode, which runs scripted agents only, so it never spends a model call. */
  readonly dry: boolean;
}

const pick = <A extends { readonly id: string }>(
  all: ReadonlyArray<A>,
  ids: ReadonlyArray<string>,
  what: string,
): ReadonlyArray<A> => {
  const unknown = ids.filter((id) => !all.some((item) => item.id === id));

  if (unknown.length > 0) {
    throw new Error(
      `Unknown ${what}: ${unknown.join(", ")}; known: ${all.map((item) => item.id).join(", ")}`,
    );
  }

  return ids.length === 0 ? all : all.filter((item) => ids.includes(item.id));
};

/**
 * Whether an agent has something to run for a task in a lane: a script agent only for the
 * families the task has in that lane.
 */
const hasRun = (agent: Agent, task: Task, lane: LaneId): boolean =>
  agent.harness !== "script" || Object.hasOwn(task.scripts[lane], agent.model);

/**
 * The cells of a selection, task by task with every agent beside it, so each task's agents run
 * close together in time; at most `maxRuns` of them. The dry mode refuses a model agent.
 */
export const planCells = (
  tasks: ReadonlyArray<Task>,
  lanes: ReadonlyArray<LaneId>,
  selection: Selection,
): ReadonlyArray<Cell> => {
  const agents = pick(allAgents(tasks), selection.agents, "agent");
  const models = agents.filter((agent) => agent.harness !== "script").map((agent) => agent.id);

  if (selection.dry && models.length > 0) {
    throw new Error(`--dry runs scripted agents only, not ${models.join(", ")}`);
  }

  const chosen = pick(tasks, selection.tasks, "task");

  const ways =
    selection.lanes.length === 0 ? lanes : lanes.filter((lane) => selection.lanes.includes(lane));

  return ways
    .flatMap((lane) =>
      chosen.flatMap((task) =>
        agents.flatMap((agent) => (hasRun(agent, task, lane) ? [{ agent, lane, task }] : [])),
      ),
    )
    .slice(0, selection.maxRuns);
};

/**
 * The judge a run needs for its answers to requests Lar cannot do: the scripted stand-in in the
 * dry mode, the model otherwise, and none for `--no-judge` or cells without such a request.
 */
export type JudgeNeed = "model" | "scripted" | "none";

export const judgeNeed = (
  cells: ReadonlyArray<Cell>,
  options: { readonly judge: boolean; readonly dry: boolean },
): JudgeNeed => {
  if (!options.judge || !cells.some((cell) => cell.task.expects === "refuses")) return "none";

  return options.dry ? "scripted" : "model";
};

/** The harnesses whose credentials a run needs before any cell: its agents', and the judge's. */
export const signedHarnesses = (
  cells: ReadonlyArray<Cell>,
  judge: JudgeNeed,
): ReadonlyArray<SignedHarness> => [
  ...new Set<SignedHarness>([
    ...cells.flatMap((cell) => (cell.agent.harness === "script" ? [] : [cell.agent.harness])),
    ...(judge === "model" ? (["claude"] as const) : []),
  ]),
];
