import { Option, Predicate, Schema } from "effect";

import type { ToolCall, Transcript } from "./model.ts";

const ContentBlock = Schema.Struct({
  type: Schema.optionalKey(Schema.Json),
  text: Schema.optionalKey(Schema.Json),
  name: Schema.optionalKey(Schema.Json),
  id: Schema.optionalKey(Schema.Json),
  input: Schema.optionalKey(Schema.Json),
  tool_use_id: Schema.optionalKey(Schema.Json),
  content: Schema.optionalKey(Schema.Json),
  is_error: Schema.optionalKey(Schema.Json),
});

type ContentBlock = typeof ContentBlock.Type;

const TextBlock = Schema.Struct({
  text: Schema.optionalKey(Schema.Json),
});

const TranscriptMessage = Schema.Struct({
  model: Schema.optionalKey(Schema.Json),
  content: Schema.optionalKey(Schema.Json),
});

const TranscriptEvent = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.optionalKey(Schema.Json),
    parent_tool_use_id: Schema.optionalKey(Schema.Json),
    message: Schema.optionalKey(Schema.Json),
    result: Schema.optionalKey(Schema.Json),
    total_cost_usd: Schema.optionalKey(Schema.Json),
    num_turns: Schema.optionalKey(Schema.Json),
    is_error: Schema.optionalKey(Schema.Json),
  }),
);

const decodeEvent = Schema.decodeOption(TranscriptEvent);

const decodeMessage = Schema.decodeUnknownOption(TranscriptMessage);

const decodeBlock = Schema.decodeUnknownOption(ContentBlock);

const decodeTextBlock = Schema.decodeUnknownOption(TextBlock);

const decodeJsonObject = Schema.decodeUnknownOption(Schema.JsonObject);

const blocksOf = (value: Schema.Json | undefined): readonly ContentBlock[] => {
  if (!Array.isArray(value)) return [];

  return value.flatMap((item) => {
    const decoded = decodeBlock(item);

    return Option.isSome(decoded) ? [decoded.value] : [];
  });
};

const text = (value: Schema.Json | undefined): string => {
  if (Predicate.isString(value)) return value;

  if (!Array.isArray(value)) return "";

  return value
    .flatMap((item) => {
      const block = decodeTextBlock(item);

      return Option.isSome(block)
        ? [Predicate.isString(block.value.text) ? block.value.text : ""]
        : [];
    })
    .join("\n");
};

const asString = (value: Schema.Json | undefined): string => {
  if (Predicate.isString(value)) return value;

  if (Predicate.isNumber(value) || Predicate.isBoolean(value)) return String(value);

  if (value === null) return "null";

  if (value === undefined) return "undefined";

  return JSON.stringify(value);
};

/** Reads what `claude -p --output-format stream-json --verbose` printed. */
export const readTranscript = (lines: string): Transcript => {
  const pending = new Map<
    string,
    { tool: string; input: Schema.JsonObject; nested: boolean; at: number }
  >();

  const calls: ToolCall[] = [];
  const said: string[] = [];
  const replies: string[] = [];
  let costUsd = 0;
  let turns = 0;
  let model = "";
  let harnessError: string | undefined;

  for (const line of lines.split("\n")) {
    if (!line.startsWith("{")) continue;

    const decoded = decodeEvent(line);

    if (Option.isNone(decoded)) continue;

    const event = decoded.value;
    const nested = Predicate.isString(event.parent_tool_use_id);
    const message = Option.getOrUndefined(decodeMessage(event.message));

    if (event.type === "assistant") {
      if (!nested && Predicate.isString(message?.model) && message.model.startsWith("claude"))
        model = message.model;

      for (const block of blocksOf(message?.content)) {
        if (block.type === "text" && !nested) said.push(text(block.text));

        if (block.type === "tool_use") {
          const tool = asString(block.name);

          const input = Option.getOrElse(
            decodeJsonObject(block.input),
            (): Schema.JsonObject => ({}),
          );

          pending.set(asString(block.id), { tool, input, nested, at: calls.length });
          calls.push({ tool, input, output: "", failed: false, nested });
        }
      }
    }

    if (event.type === "user")
      for (const block of blocksOf(message?.content)) {
        const call = pending.get(asString(block.tool_use_id));

        if (block.type !== "tool_result" || call === undefined) continue;
        calls[call.at] = {
          tool: call.tool,
          input: call.input,
          nested: call.nested,
          output: text(block.content),
          failed: block.is_error === true,
        };
      }

    if (event.type === "result") {
      replies.push(text(event.result));

      if (Predicate.isNumber(event.total_cost_usd)) costUsd = event.total_cost_usd;

      if (Predicate.isNumber(event.num_turns)) turns += event.num_turns;

      if (event.is_error === true) harnessError = text(event.result).slice(0, 300) || "error";
    }
  }

  if (replies.length === 0) harnessError ??= "no result event";

  return { calls, said, replies, costUsd, turns, model, harnessError };
};
