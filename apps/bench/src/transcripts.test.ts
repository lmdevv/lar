import { describe, expect, it } from "vitest";

import { readClaudeTranscript, readCodexTranscript } from "./transcripts.ts";

const lines = (...events: ReadonlyArray<object>): string =>
  events.map((event) => JSON.stringify(event)).join("\n");

describe("readCodexTranscript", () => {
  it("reads the last agent message and sums every turn's tokens", () => {
    const first = lines(
      { type: "thread.started", thread_id: "t" },
      { type: "item.completed", item: { type: "agent_message", text: "Looking it up." } },
      { type: "item.completed", item: { type: "command_execution", command: "lar --help" } },
      {
        type: "turn.completed",
        usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50 },
      },
    );

    const second = lines(
      { type: "item.completed", item: { type: "agent_message", text: "Playing Gazing." } },
      {
        type: "turn.completed",
        usage: { input_tokens: 2000, cached_input_tokens: 1400, output_tokens: 150 },
      },
    );

    const transcript = readCodexTranscript(`${first}\nnot json\n${second}`, "gpt-6.2-sol");

    expect(transcript.answer).toBe("Playing Gazing.");
    expect(transcript.tokens).toEqual({ input: 3000, cachedInput: 2000, output: 200 });
    // 1000 fresh at $2, 2000 cached at $0.10, 200 out at $10, per million.
    expect(transcript.costUsd).toBeCloseTo((1000 * 2 + 2000 * 0.1 + 200 * 10) / 1_000_000, 12);
    expect(transcript.failure).toBeNull();
    // The command is a step; messages are not.
    expect(transcript.steps).toBe(1);
  });

  it("calls a run the provider refused before any answer not run", () => {
    const transcript = readCodexTranscript(
      lines({ type: "turn.failed", error: { message: "You've hit your usage limit." } }),
      "gpt-6.2-sol",
    );

    expect(transcript.failure).toBe("You've hit your usage limit.");
    expect(transcript.tokens).toBeNull();
    expect(transcript.costUsd).toBeNull();
  });

  it("calls a run whose credential the provider refused not run", () => {
    const transcript = readCodexTranscript(
      lines({
        type: "turn.failed",
        error: { message: "unexpected status 401 Unauthorized: Incorrect API key provided" },
      }),
      "gpt-6.2-sol",
    );

    expect(transcript.failure).toBe(
      "unexpected status 401 Unauthorized: Incorrect API key provided",
    );
  });

  it("keeps a run that failed for its own reasons graded", () => {
    const transcript = readCodexTranscript(
      lines({ type: "error", message: "stream disconnected before completion" }),
      "gpt-6.2-sol",
    );

    expect(transcript.failure).toBeNull();
  });

  it("has no cost for a model without a price", () => {
    const transcript = readCodexTranscript(
      lines({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 1 } }),
      "some-other-model",
    );

    expect(transcript.tokens).toEqual({ input: 10, cachedInput: 0, output: 1 });
    expect(transcript.costUsd).toBeNull();
  });
});

const usage = (input: number, read: number, created: number, output: number) => ({
  inputTokens: input,
  outputTokens: output,
  cacheReadInputTokens: read,
  cacheCreationInputTokens: created,
  costUSD: 0,
});

describe("readClaudeTranscript", () => {
  it("reads the model, the result, every model's tokens, and the reported cost", () => {
    const transcript = readClaudeTranscript(
      lines(
        { type: "system", subtype: "init", model: "claude-sonnet-5-5", tools: [] },
        { type: "assistant", message: { content: [] } },
        {
          type: "assistant",
          message: { content: [{ type: "text" }, { type: "tool_use" }, { type: "tool_use" }] },
        },
        {
          type: "result",
          subtype: "success",
          is_error: false,
          result: "Done: Road Trip has three songs.",
          num_turns: 6,
          total_cost_usd: 0.1234,
          modelUsage: {
            "claude-sonnet-5-5": usage(10, 5000, 800, 400),
            "claude-haiku-5-5": usage(200, 0, 0, 20),
          },
        },
      ),
    );

    expect(transcript).toEqual({
      answer: "Done: Road Trip has three songs.",
      model: "claude-sonnet-5-5",
      tokens: { input: 6010, cachedInput: 5000, output: 420 },
      costUsd: 0.1234,
      failure: null,
      steps: 2,
    });
  });

  it("calls a rate-limited first turn not run", () => {
    const transcript = readClaudeTranscript(
      lines({
        type: "result",
        is_error: true,
        result: "API Error: 429 rate_limit_error",
        num_turns: 1,
      }),
    );

    expect(transcript.answer).toBe("");
    expect(transcript.failure).toBe("API Error: 429 rate_limit_error");
  });

  it("calls a run whose credential the provider refused not run", () => {
    const transcript = readClaudeTranscript(
      lines({
        type: "result",
        is_error: true,
        result: "Invalid API key · Fix external API key",
        num_turns: 1,
      }),
    );

    expect(transcript.failure).toBe("Invalid API key · Fix external API key");
  });

  it("keeps an error after the agent worked graded", () => {
    const transcript = readClaudeTranscript(
      lines({
        type: "result",
        is_error: true,
        result: "API Error: 429 rate_limit_error",
        num_turns: 12,
      }),
    );

    expect(transcript.failure).toBeNull();
  });

  it("answers an empty run for a transcript without a result", () => {
    expect(readClaudeTranscript("")).toEqual({
      answer: "",
      model: null,
      tokens: null,
      costUsd: null,
      failure: null,
      steps: 0,
    });
  });
});
