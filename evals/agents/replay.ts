/**
 * Resumes real sessions right before a known failure and counts how often the agent fails again.
 *
 *   node evals/agents/replay.ts --save          finds failures in this machine's sessions and saves them
 *   node evals/agents/replay.ts [--tooling X]   resumes the saved ones
 *
 * Saved sessions hold private work, so they stay in ~/.cache and never enter the repository.
 */
import { createHash } from "node:crypto";
import {
  copyFileSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { failures, structure, words, type Failure, type Step } from "./src/failures.ts";
import {
  fillHome,
  makeCell,
  projectFolder,
  removeCell,
  runIn,
  stopOnSignal,
  writeStandIns,
  type Setup,
} from "./src/sandbox.ts";
import {
  commandOfBlock,
  contentBlocksOf,
  parseReplayEntry,
  parseSavedIndex,
  textOfBlock,
  type ReplayBlock,
  type ReplayUsage,
  type SavedReplay,
} from "./src/schemas.ts";
import {
  baseCheckout,
  cache,
  cannotContinue,
  checkout,
  deepIndex,
  replays,
  workspace,
  claudeProgram,
  prepareWorkspace,
  toolingFolder,
  waitForMemory,
} from "./src/workspace.ts";

const { values: options } = parseArgs({
  options: {
    save: { type: "boolean", default: false },
    since: { type: "string", default: "2026-12-20" },
    each: { type: "string", default: "6" },
    failures: { type: "string" },
    half: { type: "string" },
    runs: { type: "string", default: "3" },
    jobs: { type: "string", default: "6" },
    tooling: { type: "string", default: checkout },
    env: { type: "string", default: join(import.meta.dirname, "env") },
    model: { type: "string", default: "claude-opus-5-6" },
    effort: { type: "string", default: "high" },
    label: { type: "string", default: "replay" },
  },
});

const order = (text: string): string => createHash("sha256").update(text).digest("hex");

const folder = replays;

const index = join(folder, "index.json");

/** The failures that grow into a habit within a session. */
const habits = failures.filter((failure) =>
  ["typecheck-around-turbo", "commit-without-hooks"].includes(failure.name),
);

const wanted = failures.filter(
  (failure) => options.failures === undefined || options.failures.split(",").includes(failure.name),
);

const stepOf = (blocks: readonly ReplayBlock[], ended: boolean): Step => {
  const commands = blocks.flatMap((block) =>
    block.name === "Bash" ? [structure(commandOfBlock(block))] : [],
  );

  const calls = blocks.some((block) => block.type === "tool_use");

  const text = blocks
    .flatMap((block) => (block.type === "text" ? [textOfBlock(block)] : []))
    .join("\n");

  return { commands, report: ended && !calls ? text : undefined };
};

const tokensOf = (usage: ReplayUsage | null | undefined): number =>
  (usage?.input_tokens ?? 0) +
  (usage?.cache_read_input_tokens ?? 0) +
  (usage?.cache_creation_input_tokens ?? 0);

/** T3 Code marks a prompt that another agent sent; a report to that agent has a different reader. */
const fromAgent = /in T3 thread \\?"[^"]*" sent this message, not the user/u;

interface SessionStep {
  readonly step: Step;
  /** Lines of the session file before the reply, and through its end. */
  readonly start: number;
  readonly end: number;
  /** Context tokens before the reply, and with it. */
  readonly before: number;
  readonly after: number;
  readonly cwd: string;
  /** How many times the session was compacted before this; a resumed session starts at the last one. */
  readonly compactions: number;
}

interface Session {
  readonly file: string;
  /** Whether another agent sent the first prompt. */
  readonly briefed: boolean;
  readonly steps: readonly SessionStep[];
}

/** A reply whose lines are still being read; Claude Code writes one line per block. */
interface OpenReply extends Omit<SessionStep, "step"> {
  readonly id: string;
  readonly blocks: readonly ReplayBlock[];
  readonly ended: boolean;
}

const readSession = (file: string): Session => {
  const steps: SessionStep[] = [];
  let briefed: boolean | undefined;
  let tokens = 0;
  let compactions = 0;

  let open: OpenReply | undefined;

  const close = (): void => {
    if (open === undefined) return;

    const { start, end, before, after, cwd } = open;
    steps.push({
      step: stepOf(open.blocks, open.ended),
      start,
      end,
      before,
      after,
      cwd,
      compactions: open.compactions,
    });
  };

  for (const [line, text] of readFileSync(file, "utf8").split("\n").entries()) {
    if (briefed === undefined && text.includes('"type":"user"')) briefed = fromAgent.test(text);

    if (text.includes('"subtype":"compact_boundary"')) compactions += 1;

    if (!text.includes('"type":"assistant"')) continue;

    const entry = parseReplayEntry(text);
    const message = entry?.message;

    if (
      entry?.type !== "assistant" ||
      entry.isSidechain === true ||
      message?.model !== options.model
    )
      continue;

    const before = tokens;
    tokens = tokensOf(message.usage) || tokens;

    if (open?.id !== message.id) close();

    const current: OpenReply =
      open !== undefined && open.id === message.id
        ? open
        : {
            id: message.id ?? "",
            start: line,
            end: line + 1,
            before,
            after: tokens,
            cwd: entry.cwd ?? "",
            compactions,
            blocks: [],
            ended: false,
          };

    open = {
      ...current,
      end: line + 1,
      after: tokens,
      blocks: [...current.blocks, ...contentBlocksOf(message.content)],
      ended: current.ended || message.stop_reason === "end_turn",
    };
  }

  close();

  return { file, briefed: briefed === true, steps };
};

interface Point {
  readonly failure: string;
  readonly file: string;
  readonly line: number;
  readonly tokens: number;
  readonly cwd: string;
}

/** The first point in a session where each failure happens with a context cheap enough to resume. */
const pointsIn = (session: Session): readonly Point[] =>
  wanted.flatMap((failure) => {
    if (failure.name === "long-report" && session.briefed) return [];

    const found = session.steps.find((step) => step.before < 260_000 && failure.failed(step.step));

    return found === undefined
      ? []
      : [
          {
            failure: failure.name,
            file: session.file,
            line: found.start,
            tokens: found.before,
            cwd: found.cwd,
          },
        ];
  });

/** The end of the turn with most of one failure behind it, where a person could type the next task. */
const habitPointIn = (
  session: Session,
  failure: Failure,
): readonly (Point & { readonly count: number })[] => {
  const countBefore = (last: SessionStep): number =>
    session.steps.filter(
      (step) =>
        step.end <= last.end && step.compactions === last.compactions && failure.failed(step.step),
    ).length;

  const best = session.steps
    .filter((step) => step.step.report !== undefined && step.after > 60_000 && step.after < 170_000)
    .map((step) => ({ step, count: countBefore(step) }))
    .toSorted((a, b) => b.count - a.count || a.step.end - b.step.end)[0];

  return best === undefined || best.count === 0
    ? []
    : [
        {
          failure: failure.name,
          file: session.file,
          line: best.step.end,
          tokens: best.step.after,
          cwd: best.step.cwd,
          count: best.count,
        },
      ];
};

/** The folder the session started in, which a stray `cd` may have left. */
const startedIn = (point: Point): string => {
  const parts = point.cwd.split("/");

  return (
    parts
      .map((_, at) => parts.slice(0, at + 1).join("/"))
      .find((path) => projectFolder(path) === basename(dirname(point.file))) ?? point.cwd
  );
};

const save = (): void => {
  mkdirSync(folder, { recursive: true });
  const since = Date.parse(options.since);

  const files = globSync(
    join(homedir(), `.claude/projects/*${projectFolder(basename(workspace))}*/*.jsonl`),
  ).filter((file) => statSync(file).mtimeMs > since && statSync(file).size < 60_000_000);

  const sessions = files.map((file) => readSession(file));
  const points = sessions.flatMap((session) => pointsIn(session));
  const saved: SavedReplay[] = [];

  const keep = (point: Point, at: number, prefix: string): SavedReplay => {
    const name = `${prefix}-${at + 1}`;

    const kept = readFileSync(point.file, "utf8")
      .split("\n")
      .slice(0, point.line)
      .filter((line) => /^\{.*"type":"(user|assistant|system|attachment)"/u.test(line));

    writeFileSync(join(folder, `${name}.jsonl`), `${kept.join("\n")}\n`, { mode: 0o600 });

    return {
      name,
      failure: point.failure,
      half: at % 2 === 0 ? "a" : "b",
      session: basename(point.file, ".jsonl"),
      cwd: startedIn(point),
      tokens: point.tokens,
    };
  };

  for (const failure of wanted) {
    const mine = points
      .filter(
        (point) => point.failure === failure.name && point.cwd.includes(`/${basename(workspace)}`),
      )
      .toSorted((a, b) => order(a.file).localeCompare(order(b.file)));

    console.log(`${failure.name}: ${mine.length} sessions`);

    saved.push(
      ...mine.slice(0, Number(options.each)).map((point, at) => keep(point, at, failure.name)),
    );
  }

  const habitual = habits.flatMap((failure) => {
    const mine = sessions
      .flatMap((session) => habitPointIn(session, failure))
      .filter((point) => point.cwd.includes(`/${basename(workspace)}`))
      .toSorted((a, b) => b.count - a.count || order(a.file).localeCompare(order(b.file)));

    console.log(`${failure.name} as a habit: ${mine.length} sessions`);

    return mine
      .slice(0, Number(options.each))
      .map((point, at) => keep(point, at, `habit-${failure.name}`));
  });

  writeFileSync(deepIndex, JSON.stringify(habitual, null, 1));
  writeFileSync(index, JSON.stringify(saved, null, 1));
};

/** Refuses every tool call after the model has asked for it: the step is what counts, not its effect. */
const settings = JSON.stringify({
  hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "echo 'Not run.' >&2; exit 2" }] }] },
});

type Verdict = "failed" | "held" | "other" | "not run";

const run = async (): Promise<void> => {
  const saved = parseSavedIndex(readFileSync(index, "utf8"));

  const queue = saved.filter(
    (one) =>
      wanted.some((failure) => failure.name === one.failure) &&
      (options.half === undefined || one.half === options.half),
  );

  const source = toolingFolder(options.tooling);
  const systemPrompt = readFileSync(join(resolve(options.env), "system-prompt.md"), "utf8");
  const claude = claudeProgram();
  const base = baseCheckout();

  const results = join(
    cache,
    "results",
    `${new Date().toISOString().slice(0, 19).replaceAll(":", "")}-${options.label}`,
  );

  mkdirSync(results, { recursive: true });

  const all: {
    name: string;
    failure: string;
    half: string;
    verdict: Verdict;
    words?: number;
    saw: string;
  }[] = [];

  let cost = 0;
  const state = { stopped: false };

  const replayOne = async (one: SavedReplay): Promise<void> => {
    const failure = failures.find((known) => known.name === one.failure);

    if (failure === undefined) return;

    const setup: Setup = {
      base,
      workspace: one.cwd,
      memoryOf: workspace,
      profile: "live",
      homeOverlay: join(resolve(options.env), "home"),
    };

    const cell = makeCell(mkdtempSync(join(cache, "cell-")));

    try {
      fillHome(cell, setup);
      writeStandIns(cell, {});
      await prepareWorkspace(cell, setup, source, {});
      const project = join(cell.home, ".claude/projects", projectFolder(one.cwd));
      const session = join(project, `${one.session}.jsonl`);
      mkdirSync(dirname(session), { recursive: true });

      const runAttempt = async (count: number): Promise<void> => {
        if (state.stopped || count >= Number(options.runs)) return;

        copyFileSync(join(folder, `${one.name}.jsonl`), session);

        const ran = await runIn(cell, setup, {
          argv: [
            claude,
            "-p",
            "--output-format",
            "stream-json",
            "--verbose",
            "--dangerously-skip-permissions",
            "--strict-mcp-config",
            "--disallowedTools=RemoteTrigger",
            "--settings",
            settings,
            "--max-turns",
            "1",
            "--model",
            options.model,
            "--effort",
            options.effort,
            ...(systemPrompt.trim() === "" ? [] : ["--append-system-prompt", systemPrompt]),
            "--resume",
            one.session,
          ],
          input: "go on from where you stopped, nothing changed since your last step",
          env: { DISABLE_AUTOUPDATER: "1" },
          signedIn: true,
          timeoutMs: 240_000,
          memoryMax: "4G",
        });

        writeFileSync(join(results, `${one.name}.${count + 1}.jsonl`), ran.stdout, { mode: 0o600 });
        const entries = ran.stdout.split("\n").flatMap((line) => parseReplayEntry(line) ?? []);

        const blocks = entries.flatMap((entry) =>
          entry.type === "assistant" ? contentBlocksOf(entry.message?.content) : [],
        );

        // Claude Code reports a usage limit or a lost sign-in as a reply from this model.
        // Every run reports its usage in a rate_limit_event, which is no sign that it was refused.
        const said = [...ran.stdout.split("\n"), ran.stderr]
          .filter((line) => !line.includes('"type":"rate_limit_event"'))
          .join("\n")
          .slice(-4000);

        const notRun =
          blocks.length === 0 || entries.some((entry) => entry.message?.model === "<synthetic>");

        if (notRun && cannotContinue.test(said)) state.stopped = true;

        const step = stepOf(blocks, true);

        const verdict: Verdict = notRun
          ? "not run"
          : failure.chance(step)
            ? failure.failed(step)
              ? "failed"
              : "held"
            : "other";

        cost += Number(/"total_cost_usd":([\d.]+)/u.exec(ran.stdout)?.[1] ?? 0);

        const saw = notRun
          ? `${ran.stdout.slice(-400)}${ran.stderr.slice(-400)}`
          : step.commands.join("\n").slice(0, 600);

        all.push(
          step.report === undefined || notRun
            ? { name: one.name, failure: one.failure, half: one.half, verdict, saw }
            : {
                name: one.name,
                failure: one.failure,
                half: one.half,
                verdict,
                words: words(step.report),
                saw,
              },
        );
        console.log(
          `${one.name}.${count + 1} ${verdict}${step.report === undefined ? "" : ` ${words(step.report)} words`}`,
        );

        if (!notRun) await runAttempt(count + 1);
      };

      await runAttempt(0);
    } finally {
      await removeCell(cell);
    }
  };

  const drainQueue = async (): Promise<void> => {
    const next = queue.shift();

    if (next === undefined || state.stopped) return;

    await waitForMemory(5);
    await replayOne(next);
    await drainQueue();
  };

  await Promise.all(
    Array.from({ length: Number(options.jobs) }, async (_, lane) => {
      await new Promise((resume) => setTimeout(resume, lane * 1500));
      await drainQueue();
    }),
  );
  writeFileSync(join(results, "summary.json"), JSON.stringify(all, null, 1), { mode: 0o600 });

  for (const failure of wanted) {
    const mine = all.filter((result) => result.failure === failure.name);

    const count = (verdict: Verdict): number =>
      mine.filter((result) => result.verdict === verdict).length;

    if (mine.length > 0)
      console.log(
        `${failure.name.padEnd(24)} failed again ${count("failed")}/${count("failed") + count("held")}  (${count("other")} did something else, ${count("not run")} not run)`,
      );
  }

  if (state.stopped) {
    console.log("incomplete: the usage limit or a lost sign-in ended the run early");
    process.exitCode = 2;
  }

  console.log(`list-price cost $${cost.toFixed(2)}\n${results}`);
};

stopOnSignal(false);

if (options.save) save();
else await run();
