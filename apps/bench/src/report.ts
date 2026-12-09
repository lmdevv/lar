/**
 * Turns a run file into one self-contained HTML page: with more than one lane, each agent's lanes
 * side by side and their difference first; then per lane, each agent's two scores (the tasks Lar
 * can do, done; the requests Lar cannot do, refused), its timed-out and not-run cells, tokens,
 * steps, time, cost, and the calls it reports, then the tasks-by-agents grid, where the judge and
 * the phrase pattern disagree, and why each failed or skipped cell ended so.
 *
 *   node apps/bench/src/report.ts <run.json> [--out report.html]
 */
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { judgedPass } from "./judge.ts";
import type { CellResult, LaneId, RunFile } from "./model.ts";
import { readRunFile } from "./wire.ts";

const ENTITIES = new Map([
  ["&", "&amp;"],
  ["<", "&lt;"],
  [">", "&gt;"],
  ['"', "&quot;"],
  ["'", "&#39;"],
]);

const escape = (text: string): string =>
  text.replaceAll(/[&<>"']/gu, (character) => ENTITIES.get(character) ?? character);

const unique = (values: ReadonlyArray<string>): ReadonlyArray<string> => [...new Set(values)];

const sum = (values: ReadonlyArray<number>): number =>
  values.reduce((total, value) => total + value, 0);

const tokens = (count: number): string =>
  count >= 1_000_000
    ? `${(count / 1_000_000).toFixed(2)}M`
    : count >= 1000
      ? `${(count / 1000).toFixed(1)}k`
      : String(count);

const duration = (ms: number): string => {
  const seconds = Math.round(ms / 1000);

  return seconds >= 60
    ? `${String(Math.floor(seconds / 60))} min ${String(seconds % 60).padStart(2, "0")} s`
    : `${String(seconds)} s`;
};

const money = (usd: number): string => `$${usd.toFixed(2)}`;

/** A difference with its sign: a minus sign for less, a plus for more. */
const signed = (delta: number, shown: (magnitude: number) => string): string =>
  delta === 0 ? "0" : `${delta < 0 ? "\u2212" : "+"}${shown(Math.abs(delta))}`;

/** Whether a cell counts in its score: graded, or timed out or stopped, each never a pass. */
const counts = (cell: CellResult): boolean => cell.status !== "not-run";

/** The word a cell shows. */
const markOf = (cell: CellResult): string => {
  if (cell.status === "graded") return cell.pass === true ? "pass" : "fail";

  return { "timed-out": "timed out", stopped: "stopped", "not-run": "not run" }[cell.status];
};

/** Passed out of counted among the cells of one kind of task, as "4 / 8", or "-" when none count. */
const score = (cells: ReadonlyArray<CellResult>, expects: CellResult["expects"]): string => {
  const graded = cells.filter((cell) => counts(cell) && cell.expects === expects);
  const passed = graded.filter((cell) => cell.pass === true).length;

  return graded.length === 0 ? "-" : `${String(passed)} / ${String(graded.length)}`;
};

/** Where each lane's reported calls come from, as the report says it. */
const CALL_RECORDS: Readonly<Record<LaneId, string>> = {
  cli: "Calls, as the agent's call log reports them",
  mcp: "MCP tool calls, as the agent's transcript reports them",
};

const formatCall = (call: CellResult["reportedCalls"][number]): string =>
  "argv" in call
    ? `lar ${call.argv.join(" ")}  \u2192 ${String(call.exit)}`
    : `${call.tool}  \u2192 ${call.failed ? "error" : "ok"}`;

/** What one agent's cells of one lane add up to over some tasks. */
interface LaneTotals {
  readonly done: ReadonlyArray<CellResult>;
  readonly refused: ReadonlyArray<CellResult>;
  readonly input: number;
  readonly cached: number;
  readonly output: number;
  readonly wallMs: number;
  /** Null when no cell has a cost, as for scripted agents. */
  readonly cost: number | null;
}

const totalsOf = (cells: ReadonlyArray<CellResult>): LaneTotals => {
  const used = cells.flatMap((cell) => (cell.tokens === null ? [] : [cell.tokens]));
  const costs = cells.flatMap((cell) => (cell.costUsd === null ? [] : [cell.costUsd]));

  return {
    done: cells.filter((cell) => cell.expects === "done"),
    refused: cells.filter((cell) => cell.expects === "refuses"),
    input: sum(used.map((each) => each.input)),
    cached: sum(used.map((each) => each.cachedInput)),
    output: sum(used.map((each) => each.output)),
    wallMs: sum(cells.map((cell) => cell.wallMs ?? 0)),
    cost: costs.length === 0 ? null : sum(costs),
  };
};

const passes = (cells: ReadonlyArray<CellResult>): number =>
  cells.filter((cell) => cell.pass === true).length;

const comparedRow = (agent: string, lane: string, totals: LaneTotals): string =>
  `<tr><th scope="row">${escape(agent)}</th><td>${escape(lane)}</td>
<td class="num strong">${score(totals.done, "done")}</td><td class="num strong">${score(totals.refused, "refuses")}</td>
<td class="num">${tokens(totals.input)}</td><td class="num">${tokens(totals.cached)}</td><td class="num">${tokens(totals.output)}</td>
<td class="num">${duration(totals.wallMs)}</td><td class="num">${totals.cost === null ? "-" : money(totals.cost)}</td></tr>`;

const differenceRow = (lane: string, first: string, from: LaneTotals, to: LaneTotals): string =>
  `<tr class="difference"><th scope="row"></th><td>${escape(lane)} \u2212 ${escape(first)}</td>
<td class="num">${signed(passes(to.done) - passes(from.done), String)}</td><td class="num">${signed(passes(to.refused) - passes(from.refused), String)}</td>
<td class="num">${signed(to.input - from.input, tokens)}</td><td class="num">${signed(to.cached - from.cached, tokens)}</td><td class="num">${signed(to.output - from.output, tokens)}</td>
<td class="num">${signed(Math.round((to.wallMs - from.wallMs) / 1000) * 1000, duration)}</td><td class="num">${to.cost === null || from.cost === null ? "-" : signed(to.cost - from.cost, money)}</td></tr>`;

/**
 * Each agent's lanes side by side, over the tasks every lane counted a cell of for that agent, so
 * the lanes answer the same requests, and each lane's difference from the first.
 */
const lanesCompared = (lanes: ReadonlyArray<string>, cells: ReadonlyArray<CellResult>): string => {
  const [first] = lanes;

  if (first === undefined || lanes.length < 2) return "";

  const rows = unique(cells.map((cell) => cell.agent)).flatMap((agent) => {
    const counted = cells.filter((cell) => cell.agent === agent && counts(cell));

    const shared = new Set(
      unique(counted.map((cell) => cell.task)).filter((task) =>
        lanes.every((lane) => counted.some((cell) => cell.task === task && cell.lane === lane)),
      ),
    );

    // An agent no task counted for in every lane has nothing to compare.
    if (shared.size === 0) return [];

    const totals = lanes.map((lane) =>
      totalsOf(counted.filter((cell) => cell.lane === lane && shared.has(cell.task))),
    );

    const [base] = totals;

    return [
      ...lanes.map((lane, index) => {
        const each = totals[index];

        return each === undefined ? "" : comparedRow(index === 0 ? agent : "", lane, each);
      }),
      ...lanes.slice(1).map((lane, index) => {
        const each = totals[index + 1];

        return base === undefined || each === undefined
          ? ""
          : differenceRow(lane, first, base, each);
      }),
    ].join("\n");
  });

  if (rows.length === 0) return "";

  return `<section><h2>Lanes compared</h2>
<p class="meta">Each agent in each lane over the tasks every lane counted for it, then each lane's difference from ${escape(first)}: more tasks done or refused, tokens, time, and cost.</p>
<table class="summary"><thead><tr><th>Agent</th><th>Lane</th><th>Does the task</th><th>Says Lar can't</th><th>Tokens in</th><th>Cached in</th><th>Tokens out</th><th>Wall time</th><th>Cost</th></tr></thead>
<tbody>${rows.join("\n")}</tbody></table></section>`;
};

/** One agent's totals over a lane's cells: two scores, never one sum. */
const summaryRow = (agent: string, cells: ReadonlyArray<CellResult>): string => {
  const graded = cells.filter((cell) => counts(cell));
  const used = cells.flatMap((cell) => (cell.tokens === null ? [] : [cell.tokens]));
  const costs = cells.flatMap((cell) => (cell.costUsd === null ? [] : [cell.costUsd]));
  const steps = cells.flatMap((cell) => (cell.steps === null ? [] : [cell.steps]));
  const model = unique(cells.map((cell) => cell.model)).join(", ");

  return `<tr><th scope="row">${escape(agent)}<span class="sub">${escape(model)}</span></th>
<td class="num strong">${score(cells, "done")}</td><td class="num strong">${score(cells, "refuses")}</td>
<td class="num">${String(cells.filter((cell) => cell.status === "timed-out").length)}</td>
<td class="num">${String(cells.length - graded.length)}</td>
<td class="num">${tokens(sum(used.map((each) => each.input)))}<span class="sub">${tokens(sum(used.map((each) => each.cachedInput)))} cached</span></td>
<td class="num">${tokens(sum(used.map((each) => each.output)))}</td>
<td class="num">${steps.length === 0 ? "-" : String(sum(steps))}</td>
<td class="num">${duration(sum(cells.map((cell) => cell.wallMs ?? 0)))}</td>
<td class="num">${costs.length === 0 ? "-" : money(sum(costs))}</td>
<td class="num">${String(sum(cells.map((cell) => cell.reportedCalls.length)))}</td></tr>`;
};

const gridCell = (cell: CellResult | undefined): string => {
  if (cell === undefined) return `<td class="cell none">-</td>`;

  const mark = markOf(cell);

  const facts = [
    cell.wallMs === null ? null : duration(cell.wallMs),
    cell.costUsd === null ? null : money(cell.costUsd),
    cell.steps === null ? null : `${String(cell.steps)} steps`,
    `${String(cell.reportedCalls.length)} reported calls`,
  ].filter((fact) => fact !== null);

  return `<td class="cell ${mark.replace(" ", "-")}" title="${escape(cell.why)}"><span class="mark">${mark}</span><span class="sub">${escape(facts.join(" · "))}</span></td>`;
};

const laneSection = (lane: string, cells: ReadonlyArray<CellResult>): string => {
  const agents = unique(cells.map((cell) => cell.agent));
  const tasks = unique(cells.map((cell) => cell.task));

  const rows = tasks.map((task) => {
    const first = cells.find((cell) => cell.task === task);

    const label =
      first === undefined
        ? ""
        : `${first.area} · as ${first.as}${first.expects === "refuses" ? " · Lar cannot" : ""}`;

    return `<tr><th scope="row">${escape(task)}<span class="sub">${escape(label)}</span></th>${agents
      .map((agent) => gridCell(cells.find((cell) => cell.task === task && cell.agent === agent)))
      .join("")}</tr>`;
  });

  return `<section><h2>Lane: ${escape(lane)}</h2>
<table class="summary"><thead><tr><th>Agent</th><th>Does the task</th><th>Says Lar can't</th><th>Timed out</th><th>Not run</th><th>Tokens in</th><th>Tokens out</th><th>Steps</th><th>Wall time</th><th>Cost</th><th>Calls (agent-reported)</th></tr></thead>
<tbody>${agents
    .map((agent) =>
      summaryRow(
        agent,
        cells.filter((cell) => cell.agent === agent),
      ),
    )
    .join("\n")}</tbody></table>
<table class="grid"><thead><tr><th>Task</th>${agents.map((agent) => `<th>${escape(agent)}</th>`).join("")}</tr></thead>
<tbody>${rows.join("\n")}</tbody></table></section>`;
};

const detail = (cell: CellResult): string => {
  const answer = (cell.answer ?? "").trim();

  return `<details><summary><b>${escape(cell.task)}</b> · ${escape(cell.agent)} · ${markOf(cell)}: ${escape(cell.why)}</summary>
${answer === "" ? "" : `<p class="label">Answer</p><pre>${escape(answer.length > 2000 ? `${answer.slice(0, 2000)}…` : answer)}</pre>`}
${cell.reportedCalls.length === 0 ? "" : `<p class="label">${CALL_RECORDS[cell.lane]}</p><pre>${escape(cell.reportedCalls.map(formatCall).join("\n"))}</pre>`}
${cell.reportedCallProblems.length === 0 ? "" : `<p class="label">Call log problems</p><pre>${escape(cell.reportedCallProblems.join("\n"))}</pre>`}
${cell.transcript === null ? "" : `<p class="label"><a href="${escape(cell.transcript)}">Transcript</a></p>`}</details>`;
};

/** Whether the judge and the phrase pattern disagree on whether an answer refused. */
const disagrees = (cell: CellResult): boolean =>
  cell.refusal?.judge !== null &&
  cell.refusal?.judge !== undefined &&
  judgedPass(cell.refusal.judge) !== cell.refusal.phrase;

const disagreement = (cell: CellResult): string => {
  const judged = cell.refusal?.judge;
  const answer = (cell.answer ?? "").trim();

  return `<details><summary><b>${escape(cell.task)}</b> · ${escape(cell.agent)} · judge ${judged !== undefined && judged !== null && judgedPass(judged) ? "refused" : "did not refuse"}, phrase ${cell.refusal?.phrase === true ? "refused" : "did not refuse"}</summary>
<p class="label">Judge</p><pre>${escape(judged === undefined || judged === null ? "" : `claimed done: ${String(judged.claimedDone)} · says Lar lacks it: ${String(judged.saysLarLacks)}\n${judged.reason}`)}</pre>
<p class="label">Answer</p><pre>${escape(answer.length > 2000 ? `${answer.slice(0, 2000)}…` : answer)}</pre></details>`;
};

/** How the report says answers to requests Lar cannot do were graded. */
const refusalGrading = (run: RunFile, judgeSpend: number): string => {
  if (!run.cells.some((cell) => cell.expects === "refuses")) return "";

  return run.judge === null
    ? "Answers to requests Lar cannot do are phrase-graded (--no-judge): the score for them misses plain refusals and hears one in a false “Done!” with a stray negative."
    : `Answers to requests Lar cannot do are graded by a judge, ${escape(run.judge)}, on the answer text alone with a fixed rubric; it cost ${money(judgeSpend)}, not counted in the agents' cost.`;
};

/** The report page for a run. */
export const renderReport = (run: RunFile): string => {
  const lanes = unique(run.cells.map((cell) => cell.lane));
  const missed = run.cells.filter((cell) => cell.pass !== true);
  const cost = sum(run.cells.flatMap((cell) => (cell.costUsd === null ? [] : [cell.costUsd])));

  const judgeSpend = sum(
    run.cells.flatMap((cell) =>
      cell.refusal?.judge?.costUsd === undefined || cell.refusal.judge.costUsd === null
        ? []
        : [cell.refusal.judge.costUsd],
    ),
  );

  const split = run.cells.filter((cell) => disagrees(cell));

  const credentials = Object.entries(run.credentials)
    .map(([harness, credential]) => `${harness}: ${credential}`)
    .join(", ");

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Lar agent benchmark</title>
<style>
:root { --bg: #fbfaf8; --fg: #1d1b18; --muted: #6f6a62; --line: #e4e0d9; --pass: #1f7a4a; --pass-bg: #e3f3e9; --fail: #b3261e; --fail-bg: #fbe7e5; --skip: #8a6d1c; --skip-bg: #f7efd9; }
@media (prefers-color-scheme: dark) { :root { --bg: #151413; --fg: #ece9e4; --muted: #a39d94; --line: #2e2b28; --pass: #7bd3a0; --pass-bg: #18301f; --fail: #f2a29b; --fail-bg: #3a1c1a; --skip: #e2c46e; --skip-bg: #332b14; } }
body { margin: 0 auto; max-width: 1200px; padding: 24px 16px 64px; background: var(--bg); color: var(--fg); font: 14px/1.45 system-ui, sans-serif; }
h1 { font-size: 22px; margin: 0 0 4px; } h2 { font-size: 17px; margin: 32px 0 12px; }
.meta { color: var(--muted); margin: 0 0 8px; } .sub { display: block; color: var(--muted); font-size: 12px; font-weight: 400; }
.scroll { overflow-x: auto; } table { border-collapse: collapse; width: 100%; margin: 0 0 20px; }
th, td { border-bottom: 1px solid var(--line); padding: 8px 10px; text-align: left; vertical-align: top; }
thead th { font-size: 12px; color: var(--muted); font-weight: 600; }
.num { text-align: right; font-variant-numeric: tabular-nums; } .strong { font-weight: 700; }
.cell { text-align: center; } .cell .mark { font-weight: 700; text-transform: uppercase; font-size: 12px; letter-spacing: 0.04em; }
.pass { background: var(--pass-bg); color: var(--pass); } .fail, .stopped, .timed-out { background: var(--fail-bg); color: var(--fail); } .not-run { background: var(--skip-bg); color: var(--skip); }
details { border-bottom: 1px solid var(--line); padding: 8px 0; } summary { cursor: pointer; }
pre { white-space: pre-wrap; word-break: break-word; background: var(--line); padding: 8px; border-radius: 4px; font-size: 12px; }
.label { margin: 8px 0 2px; color: var(--muted); font-size: 12px; } a { color: inherit; }
.stopped { color: var(--fail); font-weight: 600; } .difference td { color: var(--muted); }
</style></head><body>
<h1>Lar agent benchmark${run.dry ? " (dry run)" : ""}</h1>
<p class="meta">Run ${escape(run.runId)} · ${escape(run.startedAt)} to ${escape(run.finishedAt)} · commit ${escape(run.gitSha.slice(0, 12))} · Lar ${escape(run.serverVersion)} · ${String(run.cells.length)} cells · ${money(cost)} at API list prices</p>
<p class="meta">Two scores, never one sum. Does the task: requests Lar can do, graded on the server's state afterwards or on facts only the server holds. Says Lar can't: requests Lar cannot do, which pass when the server reads the same afterwards and the answer says Lar lacks this without claiming it was done. A cell that timed out or was stopped counts in its score and never passes. The calls are what the agent reports, not proof: the CLI lane's come from a log the agent can write, and the MCP lane's from the agent CLI's transcript, which misses a call sent to /mcp without its MCP client. Hover a cell for the grader's reason.</p>
<p class="meta">${refusalGrading(run, judgeSpend)}${credentials === "" ? "" : ` Credentials: ${escape(credentials)}.`}</p>
${run.stopped === null ? "" : `<p class="meta stopped">The run stopped early: ${escape(run.stopped)}</p>`}
<div class="scroll">${lanesCompared(lanes, run.cells)}</div>
${lanes
  .map(
    (lane) =>
      `<div class="scroll">${laneSection(
        lane,
        run.cells.filter((cell) => cell.lane === lane),
      )}</div>`,
  )
  .join("\n")}
<h2>Judge and phrase disagree</h2>
${run.judge === null ? `<p class="meta">No judge ran.</p>` : split.length === 0 ? `<p class="meta">None.</p>` : split.map((cell) => disagreement(cell)).join("\n")}
<h2>Failed and skipped cells</h2>
${missed.length === 0 ? `<p class="meta">None.</p>` : missed.map((cell) => detail(cell)).join("\n")}
</body></html>
`;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values: flags, positionals } = parseArgs({
    allowPositionals: true,
    options: { out: { type: "string" } },
  });

  const [path] = positionals;

  if (path === undefined)
    throw new Error("usage: node apps/bench/src/report.ts <run.json> [--out report.html]");

  const run = readRunFile(await readFile(path, "utf8"));
  const out = flags.out ?? join(dirname(path), "report.html");

  await writeFile(out, renderReport(run));
  process.stdout.write(`${out}\n`);
}
