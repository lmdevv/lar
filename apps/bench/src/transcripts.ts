/**
 * Reads an agent CLI's event stream back: the agent's last message, the tokens it used, what it
 * cost, how many tools it called, and whether the provider stopped it before it worked on the task.
 */
import { Option, Schema } from "effect";

import type { Tokens } from "./model.ts";

/** What a transcript says about a run. */
export interface Transcript {
  readonly answer: string;
  readonly model: string | null;
  readonly tokens: Tokens | null;
  readonly costUsd: number | null;
  /** The tools the agent called: Codex's commands and tool calls, Claude Code's tool uses. */
  readonly steps: number;
  /** The provider's error when the agent never got to work, such as a rate limit. */
  readonly failure: string | null;
}

/** Messages that mean the provider, not the agent, stopped the run. */
const UNAVAILABLE =
  /rate.?limit|usage limit|\b429\b|overloaded|quota|model .*(not|isn't) (found|available|supported)|unknown model|does not exist|credit balance|spend limit|(?:invalid|incorrect) api key|\b401\b|unauthori[sz]ed/iu;

/** A model's price in dollars per million tokens. */
interface Price {
  readonly input: number;
  readonly cachedInput: number;
  readonly cacheWrite: number;
  readonly output: number;
}

/**
 * List prices of the models Codex runs here, in dollars per million tokens. Codex reports tokens
 * but no cost, so the run's cost is worked out from these.
 */
const CODEX_PRICES = {
  "gpt-6.2-sol": { input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 },
} satisfies Readonly<Record<string, Price>>;

const isPricedModel = (model: string): model is keyof typeof CODEX_PRICES =>
  Object.hasOwn(CODEX_PRICES, model);

const CodexEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("item.completed"),
    item: Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) }),
  }),
  Schema.Struct({
    type: Schema.Literal("turn.completed"),
    usage: Schema.Struct({
      input_tokens: Schema.Finite,
      cached_input_tokens: Schema.optionalKey(Schema.Finite),
      cache_write_input_tokens: Schema.optionalKey(Schema.Finite),
      output_tokens: Schema.Finite,
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("turn.failed"),
    error: Schema.Struct({ message: Schema.String }),
  }),
  Schema.Struct({ type: Schema.Literal("error"), message: Schema.String }),
]);

const decodeCodexEvent = Schema.decodeOption(Schema.fromJsonString(CodexEvent));

/** Codex items that are not a tool call. */
const NOT_STEPS = new Set(["agent_message", "reasoning", "todo_list"]);

/** Reads `codex exec --json` events: the last agent message, the turns' tokens, and failures. */
export const readCodexTranscript = (jsonl: string, model: string): Transcript => {
  let answer = "";
  let steps = 0;
  let failure: string | null = null;
  let input = 0;
  let cached = 0;
  let written = 0;
  let output = 0;
  let turns = 0;

  for (const line of jsonl.split("\n")) {
    const event = decodeCodexEvent(line);

    if (Option.isNone(event)) continue;

    const value = event.value;

    switch (value.type) {
      case "item.completed":
        if (value.item.type === "agent_message" && value.item.text !== undefined) {
          answer = value.item.text;
        }

        if (!NOT_STEPS.has(value.item.type)) steps += 1;

        break;
      case "turn.completed":
        turns += 1;
        input += value.usage.input_tokens;
        cached += value.usage.cached_input_tokens ?? 0;
        written += value.usage.cache_write_input_tokens ?? 0;
        output += value.usage.output_tokens;
        break;
      case "turn.failed":
        failure = value.error.message;
        break;
      case "error":
        failure = value.message;
        break;
    }
  }

  const price = isPricedModel(model) ? CODEX_PRICES[model] : null;
  // Codex counts cached and newly cached input inside `input_tokens`.
  const fresh = input - cached - written;

  return {
    answer,
    model,
    tokens: turns === 0 ? null : { input, cachedInput: cached, output },
    costUsd:
      turns === 0 || price === null
        ? null
        : (fresh * price.input +
            cached * price.cachedInput +
            written * price.cacheWrite +
            output * price.output) /
          1_000_000,
    steps,
    failure: answer === "" && failure !== null && UNAVAILABLE.test(failure) ? failure : null,
  };
};

const ModelUsage = Schema.Struct({
  inputTokens: Schema.Finite,
  outputTokens: Schema.Finite,
  cacheReadInputTokens: Schema.Finite,
  cacheCreationInputTokens: Schema.Finite,
});

const ClaudeEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("assistant"),
    message: Schema.Struct({ content: Schema.Array(Schema.Struct({ type: Schema.String })) }),
  }),
  Schema.Struct({
    type: Schema.Literal("system"),
    subtype: Schema.Literal("init"),
    model: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("result"),
    is_error: Schema.Boolean,
    result: Schema.optionalKey(Schema.String),
    total_cost_usd: Schema.optionalKey(Schema.Finite),
    modelUsage: Schema.optionalKey(Schema.Record(Schema.String, ModelUsage)),
    num_turns: Schema.optionalKey(Schema.Finite),
  }),
]);

const decodeClaudeEvent = Schema.decodeOption(Schema.fromJsonString(ClaudeEvent));

const total = (values: ReadonlyArray<number>): number =>
  values.reduce((sum, value) => sum + value, 0);

/** Reads `claude -p --output-format stream-json` events: the result, its tokens, and its cost. */
export const readClaudeTranscript = (jsonl: string): Transcript => {
  let model: string | null = null;
  let steps = 0;
  let result: Omit<Transcript, "steps"> | null = null;

  for (const line of jsonl.split("\n")) {
    const event = decodeClaudeEvent(line);

    if (Option.isNone(event)) continue;

    const value = event.value;

    if (value.type === "system") {
      model = value.model;
      continue;
    }

    if (value.type === "assistant") {
      steps += value.message.content.filter((block) => block.type === "tool_use").length;
      continue;
    }

    // Every model the session called, its own subagents and helpers included.
    const usage = Object.values(value.modelUsage ?? {});
    const text = value.result ?? "";

    result = {
      answer: value.is_error ? "" : text,
      model,
      tokens:
        usage.length === 0
          ? null
          : {
              input: total(
                usage.map(
                  (each) =>
                    each.inputTokens + each.cacheReadInputTokens + each.cacheCreationInputTokens,
                ),
              ),
              cachedInput: total(usage.map((each) => each.cacheReadInputTokens)),
              output: total(usage.map((each) => each.outputTokens)),
            },
      costUsd: value.total_cost_usd ?? null,
      failure:
        value.is_error && (value.num_turns ?? 0) <= 1 && UNAVAILABLE.test(text) ? text : null,
    };
  }

  return {
    ...(result ?? { answer: "", model, tokens: null, costUsd: null, failure: null }),
    steps,
  };
};
