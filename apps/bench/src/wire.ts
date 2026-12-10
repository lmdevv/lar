/**
 * The JSON the benchmark reads and writes outside its own memory: what `lar` prints, the stack's
 * health answer, the CLI's saved sign-in, the lane's call log, the dry mode's MCP client's record
 * of calls, the lane keys' records, a run's record of its sign-in copies, and the run file.
 */
import { Option, Schema } from "effect";

import type { Call, CallLog, ToolCall } from "./model.ts";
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

/** A run's record of where its cells hold sign-in copies, each a path under a cell's home. */
const SignInsRecord = Schema.Struct({ signIn: Schema.Array(Schema.String) });

/** The sign-in paths a run's record names. */
export const readSignIns = (text: string): ReadonlyArray<string> =>
  decodeJson(SignInsRecord, text).signIn;

/** A run's record of its sign-in paths, each once. */
export const writeSignIns = (paths: ReadonlyArray<string>): string =>
  `${JSON.stringify({ signIn: [...new Set(paths)] })}\n`;

/**
 * How the dry mode's MCP client (`mcp-client.sh`) starts each line of its record of calls on
 * stderr. The rest of the line is the call as JSON.
 */
export const CALL_MARK = "bench-mcp-call ";

const ScriptCall = Schema.Struct({ tool: Schema.String, failed: Schema.Boolean });

const decodeScriptCall = Schema.decodeOption(Schema.fromJsonString(ScriptCall));

/** The tool calls the client recorded on a scripted agent's stderr, each a line that starts with `CALL_MARK`. */
export const readScriptCalls = (stderr: string): ReadonlyArray<ToolCall> =>
  stderr.split("\n").flatMap((line) => {
    const call = line.startsWith(CALL_MARK)
      ? decodeScriptCall(line.slice(CALL_MARK.length))
      : Option.none();

    return Option.isSome(call) ? [call.value] : [];
  });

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
