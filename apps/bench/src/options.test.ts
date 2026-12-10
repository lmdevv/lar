import { describe, expect, it } from "vitest";

import { parseFlags } from "./options.ts";

const usage = (argv: ReadonlyArray<string>): string => {
  const flags = parseFlags(argv);

  return "usage" in flags ? flags.usage : "no usage error";
};

describe("parseFlags", () => {
  it("takes each agent file, repeated, and the judge's", () => {
    expect(
      parseFlags(["--agent", "a.json", "--agent", "b.json", "--judge", "judge.json"]),
    ).toMatchObject({ dry: false, agents: ["a.json", "b.json"], judge: "judge.json", scripts: [] });
  });

  it("runs the dry mode with no agent file, its script families picked by name", () => {
    expect(parseFlags(["--dry"])).toMatchObject({ dry: true, agents: [], judge: null });
    expect(parseFlags(["--dry", "--scripts", "right,adds-user"])).toMatchObject({
      scripts: ["right", "adds-user"],
    });
  });

  it("reads the grid's rows, lanes, limits, and folders", () => {
    expect(
      parseFlags([
        "--agent",
        "a.json",
        "--tasks",
        "music-play,subtitles",
        "--lanes",
        "mcp",
        "--max-runs",
        "3",
        "--timeout-minutes",
        "2",
      ]),
    ).toMatchObject({
      tasks: ["music-play", "subtitles"],
      lanes: ["mcp"],
      maxRuns: 3,
      timeoutMs: 120_000,
      out: null,
      stack: null,
    });
  });

  it("refuses a real run with no agent, pointing at the examples", () => {
    expect(usage([])).toMatch(/A real run needs --agent FILE.*apps\/bench\/agents/su);
    expect(usage(["--judge", "judge.json"])).toMatch(/A real run needs --agent FILE/u);
  });

  it("refuses an agent file or a judge in the dry mode, which runs scripts only", () => {
    expect(usage(["--dry", "--agent", "a.json"])).toMatch(/--dry runs scripted agents only/u);
    expect(usage(["--dry", "--judge", "judge.json"])).toMatch(/--dry.*scripted stand-in/u);
  });

  it("refuses script families outside the dry mode", () => {
    expect(usage(["--agent", "a.json", "--scripts", "right"])).toMatch(/--scripts.*--dry/u);
  });

  it.each([["--agents", "sonnet"], ["--no-judge"], ["--personal-sign-in"], ["--model", "opus"]])(
    "refuses a flag it does not take: %s",
    (...argv) => {
      expect(usage(argv)).toMatch(/Unknown option/u);
    },
  );

  it.each([
    [["--agent", "a.json", "--lanes", "sdk"], /Unknown lane sdk/u],
    [["--agent", "a.json", "--max-runs", "many"], /--max-runs/u],
    [["--agent", "a.json", "--timeout-minutes", "0"], /--timeout-minutes/u],
  ])("refuses %j", (argv, message) => {
    expect(usage(argv)).toMatch(message);
  });
});
