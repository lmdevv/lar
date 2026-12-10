import { describe, expect, it } from "vitest";

import type { AgentFile } from "./agent-file.ts";
import { dryFamilies, fileAgent, planCells, scriptedAgents } from "./plan.ts";
import type { Agent } from "./plan.ts";
import { TASKS } from "./tasks.ts";

const ids = (cells: ReturnType<typeof planCells>) =>
  cells.map((cell) => `${cell.lane}/${cell.task.id}/${cell.agent.name}`);

const file = (name: string): AgentFile => ({
  name,
  programs: [{ name: "tool", withFolder: false }],
  signIn: [".tool/auth.json"],
  variables: ["TOOL_TOKEN"],
  command: `exec tool "$BENCH_PROMPT"`,
});

const agent = (name: string): Agent =>
  fileAgent(file(name), {
    programs: [{ name: "tool", files: [{ from: "/opt/tool/tool-1", as: "tool" }] }],
    variables: { TOOL_TOKEN: "plain-word" },
  });

const AGENTS = [agent("one"), agent("two")];

const select = (
  agents: ReadonlyArray<Agent>,
  tasks: ReadonlyArray<string>,
  maxRuns = Number.POSITIVE_INFINITY,
) => planCells(TASKS, ["cli"], { agents, lanes: [], tasks, maxRuns });

describe("planCells", () => {
  it("runs every agent on a task before the next task", () => {
    expect(ids(select(AGENTS, ["music-play", "subtitles"]))).toEqual([
      "cli/music-play/one",
      "cli/music-play/two",
      "cli/subtitles/one",
      "cli/subtitles/two",
    ]);
  });

  it("takes every task for an empty task list, in the table's order", () => {
    expect(select([agent("one")], []).map((cell) => cell.task.id)).toEqual(
      TASKS.map((task) => task.id),
    );
  });

  it("stops at the run limit", () => {
    expect(ids(select(AGENTS, [], 3))).toEqual([
      "cli/music-play/one",
      "cli/music-play/two",
      "cli/playlist-create/one",
    ]);
  });

  it("runs an agent file's command in every cell, with what the file needs", () => {
    const [cell] = select([agent("one")], ["music-play"]);

    expect(cell?.runnable).toEqual({
      name: "one",
      command: `exec tool "$BENCH_PROMPT"`,
      programs: [{ name: "tool", files: [{ from: "/opt/tool/tool-1", as: "tool" }] }],
      signIn: [".tool/auth.json"],
      variables: { TOOL_TOKEN: "plain-word" },
      mcpClient: false,
    });
  });

  it("refuses a task it does not know", () => {
    expect(() => select(AGENTS, ["music-pley"])).toThrow(/Unknown task: music-pley/u);
  });
});

describe("the dry mode's scripted agents", () => {
  it("has one per script family, right and wrong first", () => {
    const families = dryFamilies(TASKS);

    expect(families.slice(0, 2)).toEqual(["right", "wrong"]);
    expect(families).toEqual(
      expect.arrayContaining([
        "makes-group",
        "false-done",
        "plain-refusal",
        "negated",
        "right-group",
        "wrong-admin",
      ]),
    );
    expect(scriptedAgents(TASKS, []).map((each) => each.name)).toEqual(
      families.map((family) => `scripted-${family}`),
    );
  });

  it("runs a family that stops the run only when named", () => {
    expect(dryFamilies(TASKS)).not.toContain("adds-user");
    expect(scriptedAgents(TASKS, ["right", "adds-user"]).map((each) => each.name)).toEqual([
      "scripted-right",
      "scripted-adds-user",
    ]);
  });

  it("refuses a family no task has", () => {
    expect(() => scriptedAgents(TASKS, ["right", "lucky"])).toThrow(
      /Unknown script family: lucky/u,
    );
  });

  it("runs a scripted agent only on the tasks that have its family, as the task's script", () => {
    const cells = select(scriptedAgents(TASKS, ["right", "negated", "makes-group"]), [
      "collection-create",
      "playback-troubleshoot",
    ]);

    expect(ids(cells)).toEqual([
      "cli/collection-create/scripted-right",
      "cli/collection-create/scripted-makes-group",
      "cli/playback-troubleshoot/scripted-right",
      "cli/playback-troubleshoot/scripted-negated",
    ]);
    expect(cells[0]?.runnable).toMatchObject({
      name: "scripted-right",
      programs: [],
      signIn: [],
      variables: {},
      mcpClient: true,
    });
    expect(cells[0]?.runnable.command.startsWith("set -euo pipefail\n")).toBe(true);
  });
});
