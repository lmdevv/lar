/**
 * Agent files: what the benchmark runs as an agent, one agent per JSON file at any path. A file
 * names the agent, the programs of this session's `PATH` its command needs, the sign-in files it
 * takes from this machine's home, the variables of this session it takes, and the command. The
 * benchmark knows no harness or model: it hands the command the request and the way in to Lar,
 * runs it in the jail (`runner.ts`), and grades the server after. What a file needs from this
 * machine is found in `agents.ts`.
 */
import { Schema, SchemaTransformation } from "effect";

import { isHomePath } from "./cell.ts";
import type { AgentRecord } from "./model.ts";

/** A program's name on `PATH`: one plain name, never a path. */
const ProgramName = Schema.String.check(
  Schema.isPattern(/^(?!\.{1,2}$)[\w.+-]+$/u, {
    message: "a program is a name on PATH, not a path",
  }),
);

const ProgramFields = Schema.Struct({ name: ProgramName, withFolder: Schema.Boolean });

/**
 * A program the command needs: with its folder or the file alone, or its name alone, which means
 * the file alone.
 */
const ProgramEntry = Schema.Union([
  ProgramFields,
  ProgramName.pipe(
    Schema.decodeTo(
      ProgramFields,
      SchemaTransformation.transform({
        decode: (name): typeof ProgramFields.Type => ({ name, withFolder: false }),
        encode: (program) => program.name,
      }),
    ),
  ),
]);

/** Variables the runner sets itself (`runner.ts`), which an agent cannot take from the session. */
const RUN_VARIABLES =
  /^(?:HOME|PATH|LANG|SHELL|BENCH_PROMPT|SSL_CERT_FILE|NIX_LD|NIX_LD_LIBRARY_PATH|XDG_CONFIG_HOME|NODE_USE_ENV_PROXY|HTTPS_PROXY|https_proxy|NO_PROXY|no_proxy|\w+_MCP_URL|\w+_MCP_TOKEN)$/u;

const Variable = Schema.String.check(
  Schema.isPattern(/^[A-Za-z_]\w*$/u, { message: "a variable is a plain name" }),
  Schema.makeFilter((name: string) =>
    RUN_VARIABLES.test(name) ? `${name} is a variable the run sets itself` : true,
  ),
);

const SignInPath = Schema.String.check(
  Schema.makeFilter((path: string) =>
    isHomePath(path)
      ? true
      : `${path} is not a path under the home: give it relative, with no empty, ".", or ".." part`,
  ),
);

const Name = Schema.String.check(
  Schema.isPattern(/^[a-z\d][a-z\d.-]*$/u, {
    message: "an agent's name is lowercase letters, digits, dots, and dashes",
  }),
  Schema.makeFilter((name: string) =>
    name.startsWith("scripted-") ? "names that start with scripted- are the dry mode's" : true,
  ),
);

/** An agent file as written: a program by name alone or with its folder, a command as one text or as its lines. */
const AgentFileJson = Schema.Struct({
  name: Name,
  programs: Schema.Array(ProgramEntry),
  signIn: Schema.Array(SignInPath),
  variables: Schema.Array(Variable),
  command: Schema.Union([
    Schema.String,
    Schema.Array(Schema.String).pipe(
      Schema.decodeTo(
        Schema.String,
        SchemaTransformation.transform({
          decode: (lines) => lines.join("\n"),
          encode: (text) => text.split("\n"),
        }),
      ),
    ),
  ]),
});

const decodeAgentFile = Schema.decodeSync(Schema.fromJsonString(AgentFileJson), {
  onExcessProperty: "error",
});

/** An agent file as read. */
export interface AgentFile {
  /** The report's column for it. */
  readonly name: string;
  /** Programs of this session's `PATH` its command needs, each alone or with its folder. */
  readonly programs: ReadonlyArray<{ readonly name: string; readonly withFolder: boolean }>;
  /** Sign-in files under this machine's home, relative to it. */
  readonly signIn: ReadonlyArray<string>;
  /** Names of this session's variables it gets. */
  readonly variables: ReadonlyArray<string>;
  /** Bash text the jail's shell runs in `/work`. */
  readonly command: string;
}

/** The first name `names` holds twice, or undefined. */
export const twice = (names: ReadonlyArray<string>): string | undefined =>
  names.find((name, index) => names.indexOf(name) !== index);

/** Reads an agent file's text, throwing what does not fit. */
export const parseAgentFile = (text: string): AgentFile => {
  const read = decodeAgentFile(text);
  const doubled = twice(read.programs.map((program) => program.name));

  if (doubled !== undefined) throw new Error(`The program ${doubled} is named twice`);

  if (read.command.trim() === "") throw new Error("The command is empty");

  return read;
};

/** What the run file records of an agent file: everything as read, its variables by name. */
export const agentRecord = (file: AgentFile): AgentRecord => ({
  name: file.name,
  programs: file.programs.map((program) => ({ ...program })),
  signIn: [...file.signIn],
  variables: [...file.variables],
  command: file.command,
});
