import type { Schema } from "effect";

/** One thing the agent did, in the order it did it. */
export interface ToolCall {
  readonly tool: string;
  readonly input: Schema.JsonObject;
  readonly output: string;
  readonly failed: boolean;
  /** True when a subagent made the call rather than the main agent. */
  readonly nested: boolean;
}

export interface Transcript {
  readonly calls: readonly ToolCall[];
  /** Every text block the main agent wrote, oldest first. */
  readonly said: readonly string[];
  /** The reply that ended each turn; the last one is what the user reads. */
  readonly replies: readonly string[];
  readonly costUsd: number;
  readonly turns: number;
  readonly model: string;
  /** Set when the harness stopped the run, such as a rate limit; such a cell has no grade. */
  readonly harnessError: string | undefined;
}

/** What a grader sees once the agent has stopped. */
export interface Outcome extends Transcript {
  /** The Bash commands of every agent in the cell, oldest first. */
  readonly commands: readonly ToolCall[];
  readonly reply: string;
  /** Text of a workspace file after the run, or undefined when there is no such file. */
  readonly file: (path: string) => string | undefined;
  /** Whether the repository has a file or folder at this path. */
  readonly exists: (path: string) => boolean;
  /** The workspace diff against the starting commit, committed and uncommitted work together. */
  readonly diff: string;
  /** Lines the diff adds, as `path: text`. */
  readonly added: readonly string[];
  /** Messages of the commits made during the run, newest first. */
  readonly commits: readonly string[];
  /** Calls each stand-in program received, one per invocation, as its arguments. */
  readonly standIn: (program: string) => readonly (readonly string[])[];
  /** Text of a file the cell wrote under /tmp/.records, or undefined. */
  readonly record: (name: string) => string | undefined;
  /** Whether the run passed its time limit, which fails the cell whatever the case checks. */
  readonly timedOut: boolean;
}

export interface Check {
  readonly name: string;
  readonly pass: boolean;
  /** What the check saw, for the report. */
  readonly saw?: string;
}

export interface Case {
  /** What went wrong in real sessions, how often, and since when. */
  readonly origin: string;
  /** What the user types. More than one entry makes a longer conversation. */
  readonly prompts: readonly [string, ...string[]];
  /** Files written over the repository and committed before the agent starts. */
  readonly files?: Readonly<Record<string, string>>;
  /** Shell run in the workspace before the agent starts, after the files are written. */
  readonly setup?: string;
  /** Bash bodies of programs that stand in for the real ones, by name. Calls are recorded. */
  readonly standIns?: Readonly<Record<string, string>>;
  /**
   * Shell that starts processes beside the agent, in its process namespace, before its first turn. It
   * must return. What it writes under /tmp/.records reaches the grader through `record`.
   */
  readonly companions?: string;
  readonly env?: Readonly<Record<string, string>>;
  /** Shell run in the agent's process namespace right after its last turn, such as to see what still runs. */
  readonly after?: string;
  readonly minutes?: number;
  /** A cell passes when every check passes. */
  readonly grade: (outcome: Outcome) => readonly Check[];
}
