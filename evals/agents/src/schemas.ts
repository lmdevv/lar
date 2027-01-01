import { Option, Predicate, Schema } from "effect";

import type { Case } from "./model.ts";
import type { CellResult } from "./report.ts";

const decodeClaudeState = Schema.decodeOption(Schema.fromJsonString(Schema.JsonObject));

/** Parses a Claude Code `~/.claude.json` state file into a JSON object, or empty on non-object input. */
export const parseClaudeState = (text: string): Schema.JsonObject =>
  Option.getOrElse(decodeClaudeState(text), (): Schema.JsonObject => ({}));

const CaseModule = Schema.Struct({
  default: Schema.Struct({
    origin: Schema.String,
    prompts: Schema.NonEmptyArray(Schema.String),
    files: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    setup: Schema.optionalKey(Schema.String),
    standIns: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    companions: Schema.optionalKey(Schema.String),
    env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    after: Schema.optionalKey(Schema.String),
    minutes: Schema.optionalKey(Schema.Finite),
    grade: Schema.declare((value): value is Case["grade"] => Predicate.isFunction(value)),
  }),
});

const decodeCaseModule = Schema.decodeUnknownSync(CaseModule);

/** Imports and validates an eval case module from `path`. */
export const loadCaseModule = async (path: string): Promise<Case> => {
  const imported: unknown = await import(path);

  return decodeCaseModule(imported).default;
};

const StoredOutcomeSchema = Schema.fromJsonString(
  Schema.Struct({
    diff: Schema.String,
    commits: Schema.Array(Schema.String),
    standIns: Schema.Record(Schema.String, Schema.Array(Schema.Array(Schema.String))),
    files: Schema.Record(Schema.String, Schema.String),
    records: Schema.Record(Schema.String, Schema.String),
  }),
);

type StoredOutcome = typeof StoredOutcomeSchema.Type;

const decodeStoredOutcome = Schema.decodeSync(StoredOutcomeSchema);

/** Parses a saved cell `outcome.json` file. */
export const parseStoredOutcome = (text: string): StoredOutcome => decodeStoredOutcome(text);

const StoredCheck = Schema.Struct({
  name: Schema.String,
  pass: Schema.Boolean,
  saw: Schema.optionalKey(Schema.String),
});

const StoredCellGrade = Schema.Struct({
  checks: Schema.Array(StoredCheck),
  costUsd: Schema.Finite,
  turns: Schema.Finite,
  calls: Schema.Finite,
  commands: Schema.Finite,
  traps: Schema.Array(Schema.String),
  words: Schema.Finite,
  model: Schema.String,
});

const StoredCellResult = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    run: Schema.Finite,
    seconds: Schema.Finite,
    timedOut: Schema.Boolean,
    notRun: Schema.optionalKey(Schema.String),
    grade: Schema.optionalKey(StoredCellGrade),
  }),
);

const decodeCellResult = Schema.decodeSync(StoredCellResult);

/** Parses a saved cell `result.json` file. */
export const parseCellResult = (text: string): CellResult => decodeCellResult(text);

const SummarySchema = Schema.Struct({ about: Schema.Record(Schema.String, Schema.String) });

const decodeSummary = Schema.decodeUnknownSync(Schema.fromJsonString(SummarySchema));

/** Reads what a saved `summary.json` says was run. */
export const parseSummaryAbout = (text: string): Readonly<Record<string, string>> =>
  decodeSummary(text).about;

const SavedSchema = Schema.Struct({
  name: Schema.String,
  failure: Schema.String,
  /** Changes are tuned on `a` and confirmed on `b`. */
  half: Schema.Literals(["a", "b"]),
  session: Schema.String,
  cwd: Schema.String,
  tokens: Schema.Finite,
});

export type SavedReplay = typeof SavedSchema.Type;

const decodeSavedIndex = Schema.decodeSync(Schema.fromJsonString(Schema.Array(SavedSchema)));

/** Parses the saved replay index JSON file. */
export const parseSavedIndex = (text: string): readonly SavedReplay[] => decodeSavedIndex(text);

const UsageSchema = Schema.Struct({
  input_tokens: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  cache_read_input_tokens: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  cache_creation_input_tokens: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
});

export type ReplayUsage = typeof UsageSchema.Type;

const CommandInput = Schema.Struct({
  command: Schema.optionalKey(Schema.Json),
});

const decodeCommandInput = Schema.decodeUnknownOption(CommandInput);

const ReplayBlockSchema = Schema.Struct({
  type: Schema.optionalKey(Schema.Json),
  name: Schema.optionalKey(Schema.Json),
  text: Schema.optionalKey(Schema.Json),
  input: Schema.optionalKey(Schema.Json),
});

export type ReplayBlock = typeof ReplayBlockSchema.Type;

const EntryMessage = Schema.Struct({
  id: Schema.optionalKey(Schema.NullOr(Schema.String)),
  model: Schema.optionalKey(Schema.NullOr(Schema.String)),
  stop_reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
  content: Schema.optionalKey(
    Schema.NullOr(Schema.Union([Schema.String, Schema.Array(ReplayBlockSchema)])),
  ),
  usage: Schema.optionalKey(Schema.NullOr(UsageSchema)),
});

const EntrySchema = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.optionalKey(Schema.NullOr(Schema.String)),
    cwd: Schema.optionalKey(Schema.NullOr(Schema.String)),
    isSidechain: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
    message: Schema.optionalKey(Schema.NullOr(EntryMessage)),
  }),
);

type ReplayEntry = typeof EntrySchema.Type;

const decodeEntry = Schema.decodeOption(EntrySchema);

/** Parses one JSONL entry from a Claude session log, or undefined when unparsable. */
export const parseReplayEntry = (line: string): ReplayEntry | undefined =>
  Option.getOrUndefined(decodeEntry(line));

/** Extracts the command string from a replay content block's input. */
export const commandOfBlock = (block: ReplayBlock): string => {
  const input = decodeCommandInput(block.input);

  return Option.isSome(input) && Predicate.isString(input.value.command) ? input.value.command : "";
};

/** Extracts the text string from a replay content block. */
export const textOfBlock = (block: ReplayBlock): string =>
  Predicate.isString(block.text) ? block.text : "";

/** Returns the content blocks of a replay message, or an empty list when content is text or absent. */
export const contentBlocksOf = (
  content: string | readonly ReplayBlock[] | null | undefined,
): readonly ReplayBlock[] =>
  content !== undefined && content !== null && !Predicate.isString(content) ? content : [];
