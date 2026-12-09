/**
 * Reads an agent CLI's event stream back: the agent's last message, the tokens it used, what it
 * cost, how many tools it called and which MCP tools among them, and whether the provider stopped
 * it before it worked on the task.
 */
import { Option, Schema } from "effect";

import type { McpCall, Tokens } from "./model.ts";

/** What a transcript says about a run. */
export interface Transcript {
  readonly answer: string;
  readonly model: string | null;
  readonly tokens: Tokens | null;
  readonly costUsd: number | null;
  /** The tools the agent called: Codex's commands and tool calls, Claude Code's tool uses. */
  readonly steps: number;
  /** The MCP tool calls among them, with whether each answered an error. */
  readonly mcpCalls: ReadonlyArray<McpCall>;
  /**
   * How each MCP server stood when the agent started, by name, such as `connected` or `failed`,
   * where the CLI reports it: Claude Code does, Codex does not.
   */
  readonly mcpServers: Readonly<Record<string, string>>;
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
    item: Schema.Struct({
      type: Schema.String,
      text: Schema.optionalKey(Schema.String),
      server: Schema.optionalKey(Schema.String),
      tool: Schema.optionalKey(Schema.String),
      status: Schema.optionalKey(Schema.String),
    }),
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

/**
 * Reads `codex exec --json` events: the last agent message, the turns' tokens, the MCP tool calls,
 * and failures. A tool call that answered an error completes as `failed`.
 */
export const readCodexTranscript = (jsonl: string, model: string): Transcript => {
  let answer = "";
  let steps = 0;
  const mcpCalls: Array<McpCall> = [];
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

        if (
          value.item.type === "mcp_tool_call" &&
          value.item.server !== undefined &&
          value.item.tool !== undefined
        ) {
          mcpCalls.push({
            server: value.item.server,
            tool: value.item.tool,
            failed: value.item.status !== "completed",
          });
        }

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
    mcpCalls,
    mcpServers: {},
    failure: answer === "" && failure !== null && UNAVAILABLE.test(failure) ? failure : null,
  };
};

const ModelUsage = Schema.Struct({
  inputTokens: Schema.Finite,
  outputTokens: Schema.Finite,
  cacheReadInputTokens: Schema.Finite,
  cacheCreationInputTokens: Schema.Finite,
});

/** A block of a Claude Code message: text, a tool use, or a tool's result. */
const ContentBlock = Schema.Struct({
  type: Schema.String,
  id: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  tool_use_id: Schema.optionalKey(Schema.String),
  is_error: Schema.optionalKey(Schema.Boolean),
});

const ClaudeEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("assistant"),
    message: Schema.Struct({ content: Schema.Array(ContentBlock) }),
  }),
  // A user message whose content is plain text holds no tool results, so it is not read.
  Schema.Struct({
    type: Schema.Literal("user"),
    message: Schema.Struct({ content: Schema.Array(ContentBlock) }),
  }),
  Schema.Struct({
    type: Schema.Literal("system"),
    subtype: Schema.Literal("init"),
    model: Schema.String,
    mcp_servers: Schema.optionalKey(
      Schema.Array(Schema.Struct({ name: Schema.String, status: Schema.String })),
    ),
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

/** Claude Code's name for an MCP server's tool: `mcp__<server>__<tool>`. */
const CLAUDE_MCP_TOOL = /^mcp__(.+?)__(.+)$/u;

/**
 * Reads `claude -p --output-format stream-json` events: the result, its tokens, its cost, the MCP
 * tool calls, and how its MCP servers stood. A tool call that answered an error, or that has no
 * result, counts as failed.
 */
export const readClaudeTranscript = (jsonl: string): Transcript => {
  let model: string | null = null;
  let steps = 0;
  let mcpServers: Readonly<Record<string, string>> = {};
  let result: Omit<Transcript, "steps" | "mcpCalls" | "mcpServers"> | null = null;
  const uses: Array<{ readonly id: string; readonly server: string; readonly tool: string }> = [];
  const errored = new Map<string, boolean>();

  for (const line of jsonl.split("\n")) {
    const event = decodeClaudeEvent(line);

    if (Option.isNone(event)) continue;

    const value = event.value;

    if (value.type === "system") {
      model = value.model;
      mcpServers = Object.fromEntries(
        (value.mcp_servers ?? []).map((server) => [server.name, server.status]),
      );
      continue;
    }

    if (value.type === "user") {
      for (const block of value.message.content) {
        if (block.type === "tool_result" && block.tool_use_id !== undefined)
          errored.set(block.tool_use_id, block.is_error ?? false);
      }

      continue;
    }

    if (value.type === "assistant") {
      for (const block of value.message.content) {
        if (block.type !== "tool_use") continue;

        steps += 1;

        const named = CLAUDE_MCP_TOOL.exec(block.name ?? "");

        if (named?.[1] !== undefined && named[2] !== undefined && block.id !== undefined)
          uses.push({ id: block.id, server: named[1], tool: named[2] });
      }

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
    mcpCalls: uses.map(({ id, server, tool }) => ({
      server,
      tool,
      failed: errored.get(id) !== false,
    })),
    mcpServers,
  };
};

/**
 * How the dry mode's MCP client (`mcp-client.sh`) starts each line of its record of calls on
 * stderr. The rest of the line is the call as JSON.
 */
export const CALL_MARK = "bench-mcp-call ";

const ScriptCall = Schema.Struct({ tool: Schema.String, failed: Schema.Boolean });

const decodeScriptCall = Schema.decodeOption(Schema.fromJsonString(ScriptCall));

/**
 * The tool calls the dry mode's MCP client (`mcp-client.sh`) recorded on a scripted agent's
 * stderr, each a line that starts with `CALL_MARK`, all to `server`.
 */
export const readScriptCalls = (stderr: string, server: string): ReadonlyArray<McpCall> =>
  stderr.split("\n").flatMap((line) => {
    const call = line.startsWith(CALL_MARK)
      ? decodeScriptCall(line.slice(CALL_MARK.length))
      : Option.none();

    return Option.isSome(call) ? [{ server, ...call.value }] : [];
  });
