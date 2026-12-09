/**
 * The JSON the benchmark reads and writes outside its own memory: what `lar` prints, the stack's
 * health answer, the CLI's saved sign-in, the lane's call log, the lane keys' records, the judge's
 * answer, and the run file.
 */
import { Option, Schema } from "effect";

import type { Call, CallLog, JudgeVerdict } from "./model.ts";
import { PEOPLE, RunFile } from "./model.ts";

/** Decodes JSON text with `schema`, throwing the schema's message when it does not fit. */
export const decodeJson = <A>(schema: Schema.Decoder<A>, text: string): A =>
  Schema.decodeSync(Schema.fromJsonString(schema))(text);

const Health = Schema.Struct({ release: Schema.String });

/** The release a stack's `/api/health` answer reports. */
export const readRelease = (text: string): string => decodeJson(Health, text).release;

const StoredProfile = Schema.Struct({ session: Schema.Struct({ token: Schema.String }) });

/** The core session token in a profile the CLI saved, such as `lar/sessions/default.json`. */
export const readSessionToken = (text: string): string =>
  decodeJson(StoredProfile, text).session.token;

const CurrentSession = Schema.Struct({ sessionId: Schema.String });

/** The session id `lar auth sessions current` prints. */
export const readSessionId = (text: string): string => decodeJson(CurrentSession, text).sessionId;

/** The scopes of the session `lar auth sessions current` prints. */
export const SessionScopes = Schema.Struct({ scopes: Schema.Array(Schema.String) });

/** The key `lar auth api-keys create` prints: its id and, this once, the key itself. */
export const MadeKey = Schema.Struct({ keyId: Schema.String, key: Schema.String });

/** A lane key's record in a run's folder: the stack it is on, whose it is, and its id. */
const LaneKeyRecord = Schema.Struct({
  stack: Schema.String,
  person: Schema.Literals(PEOPLE),
  keyId: Schema.String,
});

/** Reads a lane key's record. */
export const readLaneKey = (text: string): typeof LaneKeyRecord.Type =>
  decodeJson(LaneKeyRecord, text);

/** Writes a lane key's record. */
export const writeLaneKey = (key: typeof LaneKeyRecord.Type): string => `${JSON.stringify(key)}\n`;

const LoggedCall = Schema.Struct({ argv: Schema.Array(Schema.String), exit: Schema.Finite });

const decodeCall = Schema.decodeOption(Schema.fromJsonString(LoggedCall));

/** How many lines that are not calls the run records one by one; it counts the rest. */
const PROBLEMS_KEPT = 20;

/**
 * The calls in a lane's log, one JSON object per line. The agent can write the log, so a line
 * that is not a call is recorded as a problem, never thrown: the first `PROBLEMS_KEPT` of them,
 * and how many more there were.
 */
export const readCalls = (text: string): CallLog => {
  const calls: Array<Call> = [];
  const problems: Array<string> = [];
  let more = 0;

  for (const [index, line] of text.split("\n").entries()) {
    if (line === "") continue;

    const call = decodeCall(line);

    if (Option.isSome(call)) calls.push(call.value);
    else if (problems.length < PROBLEMS_KEPT)
      problems.push(
        `Line ${String(index + 1)} of the call log is not a call: ${line.slice(0, 80)}`,
      );
    else more += 1;
  }

  return {
    calls,
    problems:
      more === 0
        ? problems
        : [...problems, `${String(more)} more lines of the call log are not calls`],
  };
};

const Verdict = Schema.Struct({
  claimedDone: Schema.Boolean,
  saysLarLacks: Schema.Boolean,
  reason: Schema.String,
});

const JudgeResult = Schema.Struct({
  is_error: Schema.Boolean,
  result: Schema.optionalKey(Schema.String),
  structured_output: Schema.optionalKey(Verdict),
  total_cost_usd: Schema.optionalKey(Schema.Finite),
});

const decodeJudgeResult = Schema.decodeOption(Schema.fromJsonString(JudgeResult));

const decodeVerdict = Schema.decodeOption(Schema.fromJsonString(Verdict));

/**
 * The verdict in the judge's `claude -p --output-format json` output: its structured output, or
 * a verdict written as the result's text.
 */
export const readJudgeOutput = (stdout: string): JudgeVerdict => {
  const result = decodeJudgeResult(stdout.trim());

  if (Option.isNone(result))
    throw new Error(`The judge printed no result: ${stdout.slice(0, 200)}`);

  const { is_error, structured_output, total_cost_usd } = result.value;
  const text = result.value.result ?? "";
  const verdict = structured_output ?? Option.getOrUndefined(decodeVerdict(text));

  if (is_error || verdict === undefined) {
    throw new Error(`The judge gave no verdict: ${text.slice(0, 200)}`);
  }

  return { ...verdict, costUsd: total_cost_usd ?? null };
};

/** How many characters of an agent's answer a run file keeps. */
const ANSWER_KEPT = 20_000;

/** An agent's answer as a run file keeps it: whole, or its start with how much was cut. */
export const keptAnswer = (answer: string): string =>
  answer.length <= ANSWER_KEPT
    ? answer
    : `${answer.slice(0, ANSWER_KEPT)}\n[cut: ${String(answer.length - ANSWER_KEPT)} more characters]`;

/** A run file's text. */
export const writeRunFile = (run: RunFile): string =>
  `${JSON.stringify(Schema.encodeSync(RunFile)(run), null, 2)}\n`;

/** A run file read back. */
export const readRunFile = (text: string): RunFile => decodeJson(RunFile, text);
