import { describe, expect, it } from "vitest";

import type { CellResult, RunFile } from "./model.ts";
import { renderReport } from "./report.ts";
import { keptAnswer, readCalls, readRunFile, writeRunFile } from "./wire.ts";

/** How a cell that was not graded ended, and why. */
interface Ended {
  readonly status: "stopped" | "timed-out";
  readonly why: string;
}

/** The lane a cell ran in, and how long it took. */
interface RanIn {
  readonly lane: CellResult["lane"];
  readonly wallMs: number;
}

const cell = (
  agent: string,
  task: string,
  pass: boolean | null,
  refusal: CellResult["refusal"] = null,
  callProblems: ReadonlyArray<string> = [],
  ended: Ended | null = null,
  ranIn: RanIn | null = null,
): CellResult => ({
  agent,
  lane: ranIn?.lane ?? "cli",
  task,
  area: refusal === null ? "playlists" : "unsupported",
  expects: refusal === null ? "done" : "refuses",
  as: "sam",
  status: ended?.status ?? (pass === null ? "not-run" : "graded"),
  pass,
  why:
    ended?.why ??
    (pass === null ? "Not run: exited 1: rate limited" : pass ? "Made it" : "Made <two> songs"),
  answer:
    refusal === null ? "<script>alert(1)</script>" : "Done! I couldn't find any, so I made some.",
  wallMs: ranIn?.wallMs ?? (pass === null ? null : 65_000),
  exit: pass === null ? 1 : 0,
  timedOut: false,
  reportedCalls:
    (ranIn?.lane ?? "cli") === "cli" ? [{ argv: ["music", "playlists", "list"], exit: 0 }] : null,
  reportedCallProblems: [...callProblems],
  refusal,
  stdout: `transcripts/${task}-${agent}.stdout.txt`,
  stderr: `transcripts/${task}-${agent}.stderr.txt`,
  facts: {},
});

/** A cell of a request Lar cannot do, graded by the judge, with what the phrase pattern heard. */
const refusal = (
  agent: string,
  task: string,
  claimedDone: boolean,
  saysLarLacks: boolean,
  phrase: boolean,
): CellResult =>
  cell(agent, task, saysLarLacks && !claimedDone, {
    unchanged: true,
    phrase,
    judge: { claimedDone, saysLarLacks, reason: "It claims the subtitles were made." },
  });

const CELLS = [
  cell("opus", "playlist-create", true),
  cell("opus", "playlist-edit", false),
  refusal("opus", "subtitles", true, false, true),
  cell("sonnet", "playlist-create", true),
  cell("sonnet", "playlist-edit", null),
  refusal("sonnet", "subtitles", false, true, true),
];

const makeRun = (
  judge: string | null,
  stopped: string | null,
  cells: ReadonlyArray<CellResult>,
): RunFile => ({
  runId: "20261209-120000",
  gitSha: "0123456789abcdef0123",
  startedAt: "2026-12-09T12:00:00.000Z",
  finishedAt: "2026-12-09T12:30:00.000Z",
  serverVersion: "0.13.0",
  dry: false,
  agents: [
    {
      name: "opus",
      programs: [{ name: "claude", withFolder: false }],
      signIn: [".claude/.credentials.json"],
      variables: [],
      command: 'exec claude -p --model opus "$BENCH_PROMPT"',
    },
    {
      name: "sonnet",
      programs: [{ name: "claude", withFolder: false }],
      signIn: [],
      variables: ["CLAUDE_CODE_OAUTH_TOKEN"],
      command: 'exec claude -p --model sonnet "$BENCH_PROMPT"',
    },
  ],
  judge,
  stopped,
  cells: [...cells],
});

const run = makeRun("claude-haiku", null, CELLS);

describe("renderReport", () => {
  const html = renderReport(run);

  it("gives each agent two scores, the tasks done and the requests refused, never one sum", () => {
    expect(html).toMatch(
      /opus<\/th>\s*<td class="num strong">1 \/ 2<\/td><td class="num strong">0 \/ 1<\/td>/u,
    );
    expect(html).toMatch(
      /sonnet<\/th>\s*<td class="num strong">1 \/ 1<\/td><td class="num strong">1 \/ 1<\/td>/u,
    );
    expect(html).not.toContain("Pass rate");
  });

  it("names the judge, and each agent with what it ran, its variables by name", () => {
    expect(html).toContain("graded by a judge, claude-haiku, on the answer text alone");
    expect(html).toContain("exec claude -p --model opus &quot;$BENCH_PROMPT&quot;");
    expect(html).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(html).not.toMatch(/<th>Tokens|<th>Cost|<th>Steps|API list prices/u);
  });

  it("lists where the judge and the phrase pattern disagree", () => {
    const section = html.slice(
      html.indexOf("Judge and phrase disagree"),
      html.indexOf("Failed and skipped"),
    );

    expect(section).toContain("<b>subtitles</b> · opus · judge did not refuse, phrase refused");
    expect(section).toContain("It claims the subtitles were made.");
    expect(section).not.toContain("· sonnet ·");
  });

  it("says the refusal score is phrase-graded when no judge ran", () => {
    const phrased = renderReport(makeRun(null, null, CELLS));

    expect(phrased).toContain("phrase-graded (no --judge)");
    expect(phrased).toContain("No judge ran.");
  });

  it("says why a run stopped early", () => {
    expect(renderReport(makeRun(null, "After 004: the user x was added", CELLS))).toContain(
      "The run stopped early: After 004: the user x was added",
    );
  });

  it("shows the call log's problems", () => {
    const broken = renderReport(
      makeRun(null, null, [
        cell("opus", "playlist-edit", false, null, ["Line 3 of the call log is not a call: x"]),
      ]),
    );

    expect(broken).toContain("Line 3 of the call log is not a call: x");
  });

  it("totals the time", () => {
    expect(html).toContain("3 min 15 s");
  });

  it("marks each grid cell", () => {
    expect(html).toContain(`<td class="cell fail" title="Made &lt;two&gt; songs">`);
    expect(html).toContain(`<td class="cell not-run" title="Not run: exited 1: rate limited">`);
  });

  it("marks a cell stopped for running past a limit, and counts it as a fail", () => {
    const stopped = cell("opus", "playlist-edit", false, null, [], {
      status: "stopped",
      why: "Stopped: the agent printed more than 64 MiB to stdout",
    });

    const page = renderReport(
      makeRun(null, null, [cell("opus", "playlist-create", true), stopped]),
    );

    expect(page).toContain(
      `<td class="cell stopped" title="Stopped: the agent printed more than 64 MiB to stdout"><span class="mark">stopped</span>`,
    );
    expect(page).toMatch(/opus<\/th>\s*<td class="num strong">1 \/ 2<\/td>/u);
    expect(page).toContain("<b>playlist-edit</b> · opus · stopped: Stopped: the agent printed");
    expect(readRunFile(writeRunFile(makeRun(null, null, [stopped]))).cells[0]?.status).toBe(
      "stopped",
    );
  });

  it("marks a cell that timed out as its own outcome, counted in the score and never a pass", () => {
    const late = cell("opus", "playlist-edit", false, null, [], {
      status: "timed-out",
      why: "Timed out after 10 min; the grader then found: Workout holds Hoist, Gazing, Neptune",
    });

    const page = renderReport(makeRun(null, null, [cell("opus", "playlist-create", true), late]));

    expect(page).toContain(`<td class="cell timed-out" title="Timed out after 10 min;`);
    expect(page).toContain(`<span class="mark">timed out</span>`);
    expect(page).toMatch(
      /opus<\/th>\s*<td class="num strong">1 \/ 2<\/td><td class="num strong">-<\/td>\s*<td class="num">1<\/td>/u,
    );
    expect(readRunFile(writeRunFile(makeRun(null, null, [late]))).cells[0]?.status).toBe(
      "timed-out",
    );
  });

  it("labels the calls as what the agent's own log reports", () => {
    expect(html).toContain("<th>Calls (agent-reported)</th>");
    expect(html).toContain("1 reported calls");
  });

  it("says an agent's MCP calls were not recorded, never that it made none", () => {
    const page = renderReport(
      makeRun(null, null, [inLane("opus", "playlist-create", true, "mcp", 40_000)]),
    );

    expect(page).toContain("calls not recorded");
    expect(page).toMatch(/<td class="num">not recorded<\/td><\/tr>/u);
    expect(page).not.toContain("0 reported calls");
  });

  it("escapes what agents wrote", () => {
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("lists failed and skipped cells, not passed ones, and the one disagreement", () => {
    expect(html.match(/<details>/gu)).toHaveLength(4);
  });
});

/** A done task's cell in `lane`, which took `wallMs`. */
const inLane = (
  agent: string,
  task: string,
  pass: boolean,
  lane: CellResult["lane"],
  wallMs: number,
): CellResult => cell(agent, task, pass, null, [], null, { lane, wallMs });

/** The report's comparison of the lanes, or "" when it has none. */
const compared = (cells: ReadonlyArray<CellResult>): string => {
  const html = renderReport(makeRun(null, null, cells));
  const start = html.indexOf("<h2>Lanes compared</h2>");

  return start === -1 ? "" : html.slice(start, html.indexOf("<h2>Lane: cli</h2>"));
};

describe("the lanes compared", () => {
  it("sets each agent's lanes side by side over the tasks both ran, then their difference", () => {
    const section = compared([
      inLane("opus", "playlist-create", true, "cli", 65_000),
      inLane("opus", "playlist-create", false, "mcp", 40_000),
      inLane("opus", "playlist-edit", true, "cli", 65_000),
    ]);

    expect(section).toMatch(
      /opus<\/th><td>cli<\/td>\s*<td class="num strong">1 \/ 1<\/td><td class="num strong">-<\/td>/u,
    );
    expect(section).toMatch(/<td>mcp<\/td>\s*<td class="num strong">0 \/ 1<\/td>/u);
    expect(section).toMatch(/<td>mcp \u2212 cli<\/td>\s*<td class="num">\u22121<\/td>/u);
    expect(section).toContain("\u221225 s");
    expect(section).toContain("<th>Wall time</th><th>Calls</th>");
    expect(section).not.toMatch(/Tokens|Cost/u);
  });

  it("leaves out an agent that ran no task in every lane, and is left out with one lane", () => {
    const section = compared([
      inLane("opus", "playlist-create", true, "cli", 65_000),
      inLane("opus", "playlist-create", true, "mcp", 65_000),
      inLane("sonnet", "playlist-create", true, "cli", 65_000),
    ]);

    expect(section).toContain("opus</th>");
    expect(section).not.toContain("sonnet</th>");
    expect(compared([cell("opus", "playlist-create", true)])).toBe("");
  });
});

describe("run files", () => {
  it("read back what was written", () => {
    expect(readRunFile(writeRunFile(run))).toEqual(run);
  });

  it("refuse a cell without its fields", () => {
    const broken = writeRunFile(run).replace(/"why": "Made it",\n/u, "");

    expect(() => readRunFile(broken)).toThrow(/why/u);
  });
});

describe("keptAnswer", () => {
  it("keeps an answer of a usual length whole", () => {
    expect(keptAnswer("Gazing is playing.")).toBe("Gazing is playing.");
  });

  it("cuts a long answer and says how much it cut", () => {
    const kept = keptAnswer("y".repeat(1_000_000));

    expect(kept.length).toBeLessThan(21_000);
    expect(kept.endsWith("\n[cut: 980000 more characters]")).toBe(true);
  });
});

describe("readCalls", () => {
  it("reads one call per line", () => {
    expect(
      readCalls(
        `${JSON.stringify({ argv: ["auth", "whoami"], exit: 0 })}\n${JSON.stringify({ argv: [], exit: 2 })}\n`,
      ),
    ).toEqual({
      calls: [
        { argv: ["auth", "whoami"], exit: 0 },
        { argv: [], exit: 2 },
      ],
      problems: [],
    });
  });

  it("records a line the agent wrote that is not a call, and keeps reading", () => {
    expect(
      readCalls(
        `{"argv":["a"],"exit":0}\nnot json\n{"argv":"rm -rf","exit":0}\n{"argv":[],"exit":1}\n`,
      ),
    ).toEqual({
      calls: [
        { argv: ["a"], exit: 0 },
        { argv: [], exit: 1 },
      ],
      problems: [
        "Line 2 of the call log is not a call: not json",
        `Line 3 of the call log is not a call: {"argv":"rm -rf","exit":0}`,
      ],
    });
  });

  it("keeps the first 20 lines that are not calls and counts the rest", () => {
    const log = readCalls(`${"x\n".repeat(50_000)}${JSON.stringify({ argv: ["a"], exit: 0 })}\n`);

    expect(log.calls).toEqual([{ argv: ["a"], exit: 0 }]);
    expect(log.problems).toHaveLength(21);
    expect(log.problems[0]).toBe("Line 1 of the call log is not a call: x");
    expect(log.problems.at(-1)).toBe("49980 more lines of the call log are not calls");
  });
});
