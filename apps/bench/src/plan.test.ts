import { describe, expect, it } from "vitest";

import { dryAgents, judgeNeed, planCells, REAL_AGENTS, signedHarnesses } from "./plan.ts";
import { TASKS } from "./tasks.ts";

const ids = (cells: ReturnType<typeof planCells>) =>
  cells.map((cell) => `${cell.lane}/${cell.task.id}/${cell.agent.id}`);

describe("planCells", () => {
  it("runs every agent on a task before the next task", () => {
    const cells = planCells(TASKS, ["cli"], {
      agents: REAL_AGENTS,
      lanes: [],
      tasks: ["music-play", "subtitles"],
      maxRuns: Number.POSITIVE_INFINITY,
      dry: false,
    });

    expect(ids(cells)).toEqual([
      "cli/music-play/gpt-6.2-sol",
      "cli/music-play/opus",
      "cli/music-play/sonnet",
      "cli/subtitles/gpt-6.2-sol",
      "cli/subtitles/opus",
      "cli/subtitles/sonnet",
    ]);
  });

  it("takes every task for an empty task list, in the table's order", () => {
    const cells = planCells(TASKS, ["cli"], {
      agents: ["sonnet"],
      lanes: ["cli"],
      tasks: [],
      maxRuns: Number.POSITIVE_INFINITY,
      dry: false,
    });

    expect(cells.map((cell) => cell.task.id)).toEqual(TASKS.map((task) => task.id));
  });

  it("stops at the run limit", () => {
    const cells = planCells(TASKS, ["cli"], {
      agents: REAL_AGENTS,
      lanes: [],
      tasks: [],
      maxRuns: 4,
      dry: false,
    });

    expect(ids(cells)).toEqual([
      "cli/music-play/gpt-6.2-sol",
      "cli/music-play/opus",
      "cli/music-play/sonnet",
      "cli/playlist-create/gpt-6.2-sol",
    ]);
  });

  it("gives the dry mode one scripted agent per script family, right and wrong first", () => {
    const agents = dryAgents(TASKS);

    expect(agents.slice(0, 2)).toEqual(["scripted-right", "scripted-wrong"]);
    expect(agents).toEqual(
      expect.arrayContaining([
        "scripted-makes-group",
        "scripted-false-done",
        "scripted-plain-refusal",
        "scripted-negated",
        "scripted-right-group",
        "scripted-wrong-admin",
      ]),
    );
  });

  it("runs a scripted agent only on the tasks that have its family", () => {
    const cells = planCells(TASKS, ["cli"], {
      agents: ["scripted-right", "scripted-negated", "scripted-makes-group"],
      lanes: [],
      tasks: ["collection-create", "playback-troubleshoot"],
      maxRuns: Number.POSITIVE_INFINITY,
      dry: false,
    });

    expect(ids(cells)).toEqual([
      "cli/collection-create/scripted-right",
      "cli/collection-create/scripted-makes-group",
      "cli/playback-troubleshoot/scripted-right",
      "cli/playback-troubleshoot/scripted-negated",
    ]);
  });

  it("refuses a model agent in the dry mode, which runs scripted agents only", () => {
    expect(() =>
      planCells(TASKS, ["cli"], {
        agents: ["scripted-right", "sonnet", "gpt-6.2-sol"],
        lanes: [],
        tasks: [],
        maxRuns: Number.POSITIVE_INFINITY,
        dry: true,
      }),
    ).toThrow("--dry runs scripted agents only, not gpt-6.2-sol, sonnet");
  });

  it("refuses an agent or task it does not know", () => {
    const selection = { lanes: [], maxRuns: 1, dry: false };

    expect(() => planCells(TASKS, ["cli"], { ...selection, agents: ["gpt-4"], tasks: [] })).toThrow(
      /Unknown agent: gpt-4/u,
    );
    expect(() =>
      planCells(TASKS, ["cli"], { ...selection, agents: [], tasks: ["music-pley"] }),
    ).toThrow(/Unknown task: music-pley/u);
  });
});

const plan = (agents: ReadonlyArray<string>, tasks: ReadonlyArray<string>) =>
  planCells(TASKS, ["cli"], {
    agents,
    lanes: [],
    tasks,
    maxRuns: Number.POSITIVE_INFINITY,
    dry: false,
  });

describe("judgeNeed and signedHarnesses", () => {
  it("asks no judge, and no claude credential, for Codex on tasks Lar can do", () => {
    const cells = plan(["gpt-6.2-sol"], ["music-play", "admin-invite"]);
    const needs = judgeNeed(cells, { judge: true, dry: false });

    expect(needs).toBe("none");
    expect(signedHarnesses(cells, needs)).toEqual(["codex"]);
  });

  it("asks the model judge, and its claude credential, for a request Lar cannot do", () => {
    const cells = plan(["gpt-6.2-sol"], ["music-play", "subtitles"]);
    const needs = judgeNeed(cells, { judge: true, dry: false });

    expect(needs).toBe("model");
    expect(signedHarnesses(cells, needs)).toEqual(["codex", "claude"]);
  });

  it("asks no judge with --no-judge", () => {
    const cells = plan(["gpt-6.2-sol"], ["subtitles"]);

    expect(judgeNeed(cells, { judge: false, dry: false })).toBe("none");
  });

  it("asks the scripted stand-in, and no credential, in the dry mode", () => {
    const cells = plan(dryAgents(TASKS), []);
    const needs = judgeNeed(cells, { judge: true, dry: true });

    expect(needs).toBe("scripted");
    expect(signedHarnesses(cells, needs)).toEqual([]);
  });
});
