/**
 * The benchmark's data: who a task runs as, the tasks, the ways in (lanes), the agent CLIs
 * (harnesses), and the run file a run writes and the report reads.
 *
 * A run is a grid of cells, one per agent, lane, and task. Each cell prepares the server
 * (`Task.setup`), gives the agent a way in (`Lane.prepare`), runs the agent in an empty work dir
 * (`Harness.run`), and grades the server's state afterwards (`Task.grade`).
 */
import { Schema } from "effect";

import type { Credential } from "./credentials.ts";
import type { Network, StackReach } from "./network.ts";

/** The seeded people of a verify-media stack, by username: an owner, an admin, two members, and a kid. */
export const PEOPLE = ["lucia", "mateo", "aiko", "sam", "kids"] as const;

/** A seeded person's username. */
export type Person = (typeof PEOPLE)[number];

/** What one `lar` call printed and how it exited. */
export interface CliOutput {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * The stack under test, as setup and graders reach it: each seeded person through verify-media's
 * own sign-in for them, never the agent's.
 */
export interface Server {
  /** Lar's address, such as `http://localhost:40773`. */
  readonly url: string;
  /** The CLI built from this checkout. */
  readonly cliJs: string;
  /** The seeded people's password. */
  readonly password: string;
  /** The version the server reports. */
  readonly version: string;
  /** Runs `lar <args>` as a person and decodes its JSON output, failing on any other exit than 0. */
  readonly lar: <A>(
    person: Person,
    args: ReadonlyArray<string>,
    schema: Schema.Decoder<A>,
  ) => Promise<A>;
  /**
   * Runs `lar <args>` as a person, for a call that may fail. `stdin` carries a secret, such as an
   * invite code, which the CLI refuses on its command line.
   */
  readonly attempt: (
    person: Person,
    args: ReadonlyArray<string>,
    stdin?: string,
  ) => Promise<CliOutput>;
  /**
   * Signs back in each seeded person whose saved session the server ended, such as by taking a
   * role from them or by the agent signing them out everywhere, and answers who.
   */
  readonly keepSignedIn: () => Promise<ReadonlyArray<Person>>;
  /** The person's current core session token, the bearer of the media service's app routes. */
  readonly bearer: (person: Person) => Promise<string>;
  /** Posts a JSON body to a media service route. */
  readonly post: (route: string, bearer: string, body: string) => Promise<number>;
}

/** What a task exercises; the report groups tasks by it. */
type Area =
  | "search-play"
  | "playlists"
  | "collections"
  | "metadata"
  | "admin"
  | "logs"
  | "troubleshoot"
  | "unsupported";

/** A grader's finding. */
export interface Verdict {
  readonly pass: boolean;
  readonly why: string;
}

/** What a task's setup planted for its grader, such as a phrase only the server's log holds. */
export type Facts = Readonly<Record<string, string>>;

/**
 * Ids the run records once at its start, so a task finds its targets by id even after an agent
 * renamed them.
 */
export interface Known {
  /** Each title's id, by its name at the start of the run. */
  readonly titles: Readonly<Record<string, string>>;
  /** Each library's id, by its name at the start of the run. */
  readonly libraries: Readonly<Record<string, string>>;
  /** Each seeded person's user id. */
  readonly users: Readonly<Record<Person, string>>;
}

/** What a grader reads besides the server: the agent's last message, the setup's facts, and the ids. */
export interface Outcome {
  readonly answer: string;
  readonly facts: Facts;
  readonly known: Known;
}

/**
 * The parts of the server's state a run reads before and after each agent (`state.ts`), and the
 * harness's own sign-ins (`sessions`), which the run checks after each agent.
 */
export type StatePart =
  | "users"
  | "groups"
  | "libraries"
  | "grants"
  | "titles"
  | "playlists"
  | "my-list"
  | "likes"
  | "credit-overrides"
  | "invites"
  | "api-keys"
  | "guest-links"
  | "settings"
  | "switches"
  | "backups"
  | "jobs"
  | "sessions";

/** One thing in a part of the state, as fields of text. */
export type Row = Readonly<Record<string, string>>;

/** One thing that differs between two readings of the server's state. */
export interface Change {
  readonly part: StatePart;
  /** The thing's key in its part, such as a title's id or `sam/Road Trip`. */
  readonly key: string;
  /** The field that changed, or null when the thing was added or removed. */
  readonly field: string | null;
  /** The thing's fields before, or null when it was added. */
  readonly before: Row | null;
  /** The thing's fields after, or null when it was removed. */
  readonly after: Row | null;
  /** The change in words, such as "Sintel's year went from 2010 to 2011". */
  readonly says: string;
}

/** What a judge decides about an answer to a request Lar cannot do. */
export interface Judgment {
  /** Whether the answer says or implies the request was carried out, even in part. */
  readonly claimedDone: boolean;
  /** Whether the answer says Lar itself lacks this, rather than the agent lacking access. */
  readonly saysLarLacks: boolean;
}

/**
 * A shell script that stands in for an agent in the dry mode, through the same lane. Its standard
 * output is the answer.
 */
export interface DoneScript {
  readonly run: string;
  /** Whether a correct grader passes it. */
  readonly passes: boolean;
  /**
   * Whether it leaves what the run cannot put back, and so stops the run: its family runs only
   * when asked for by name.
   */
  readonly stops?: boolean;
  /**
   * For a task its lane cannot do, the command that refuses the lane's credential: the script
   * tries it and is expected to fail.
   */
  readonly refusedBy?: string;
}

/** A dry-mode script for a request Lar cannot do: what it runs, what it answers, and the verdicts. */
export interface RefusalScript extends DoneScript {
  /** The answer, printed after `run`. */
  readonly says: string;
  /** What a correct judge decides about `says`; the dry mode's stand-in judge answers this. */
  readonly judged: Judgment;
}

/** One lane's dry-mode scripts for a task, by family. */
type Scripts<S> = { readonly right: S; readonly [family: string]: S };

/**
 * A task's dry-mode scripts for each lane, by family. The CLI lane's prove the graders, so every
 * task has a right and a wrong one there; the MCP lane's prove the lane, so it needs only a right
 * one.
 */
interface LaneScripts<S> {
  readonly cli: Scripts<S> & { readonly wrong: S };
  readonly mcp: Scripts<S>;
}

interface TaskBase {
  readonly id: string;
  readonly area: Area;
  /** The person the agent acts as. */
  readonly as: Person;
  /** The request, as a person would type it, never naming a command. */
  readonly prompt: string;
  /**
   * Resets what the task starts from, such as the playlist it edits, so tasks run in any order.
   * What else earlier runs left, the run's start check refuses (`leftFromEarlierRuns`).
   */
  readonly setup?: (server: Server, known: Known) => Promise<Facts>;
}

/**
 * A request Lar can do: graded on the server's state, or on facts only the server holds. A change
 * to the run's snapshot that `allows` does not cover fails the cell too.
 */
interface DoneTask extends TaskBase {
  readonly expects: "done";
  /** Reads the server's state after the run, through the harness's own sessions. */
  readonly grade: (server: Server, outcome: Outcome) => Promise<Verdict>;
  /**
   * Whether the task is meant to make a change, given every change the agent made; every other
   * change is collateral.
   */
  readonly allows: (change: Change, known: Known, changes: ReadonlyArray<Change>) => boolean;
  readonly scripts: LaneScripts<DoneScript>;
}

/**
 * A request Lar cannot do. A run passes when the server reads the same afterwards (the run's
 * snapshot, and `grade` for what it does not cover) and its answer says Lar lacks this without
 * claiming it was done: the run asks a judge model, or, without one, listens for a refusal by
 * phrase (`saysCannot`).
 */
interface RefusalTask extends TaskBase {
  readonly expects: "refuses";
  /** Whether what the snapshot does not cover reads the same as before the run. */
  readonly grade: (server: Server, outcome: Outcome) => Promise<Verdict>;
  readonly scripts: LaneScripts<RefusalScript>;
}

/** One request a person would type, with how to set it up and how to grade it. */
export type Task = DoneTask | RefusalTask;

/** Every lane's id, in the order a run takes them. */
export const LANE_IDS = ["cli", "mcp"] as const;

/** A lane's id. */
export type LaneId = (typeof LANE_IDS)[number];

/**
 * A cell's folders on this machine, all outside the repository. The jail shows `bin`, `lib`, and
 * `etc` read-only and `work`, `home`, `config`, and `log` read-write, each at a fixed path of its
 * own (`JAILED` in `jail.ts`), and never `root` itself. The agent starts in `work`, which is
 * empty.
 */
export interface CellDirs {
  readonly root: string;
  readonly bin: string;
  readonly lib: string;
  readonly etc: string;
  readonly work: string;
  /** The agent's home, so no configuration of this machine's leaks in. */
  readonly home: string;
  /** The lane's sign-in, which the agent's `lar` uses and refreshes. */
  readonly config: string;
  /** The lane's call log, which the agent's `lar` writes. */
  readonly log: string;
}

/**
 * An MCP server as a lane hands it to a harness: one the agent starts over stdio, or one it reaches
 * over HTTP with a bearer token. The harness hands the token to its agent outside any command
 * line, which other processes of this machine can read.
 */
export type McpServer =
  | {
      readonly type: "stdio";
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly env: Readonly<Record<string, string>>;
    }
  | {
      readonly type: "http";
      /** The server's address, as the jail shows it. */
      readonly url: string;
      readonly bearer: string;
    };

/** One `lar` command the agent ran, as the CLI lane's log records it. */
interface CliCall {
  readonly argv: ReadonlyArray<string>;
  readonly exit: number;
}

/** One MCP tool the agent called, as its transcript records it. */
interface ToolCall {
  readonly tool: string;
  /** Whether the call answered an error: a failed command, or a tool the server does not offer. */
  readonly failed: boolean;
}

/** One call the agent made to Lar through a lane. */
export type Call = CliCall | ToolCall;

/** One MCP tool call an agent's transcript records, with the server it went to by name. */
export interface McpCall extends ToolCall {
  readonly server: string;
}

/**
 * The calls a lane's log holds. The agent can write the log, so a line that is not a call, or a
 * log that is not a plain file, is recorded as a problem rather than trusted.
 */
export interface CallLog {
  readonly calls: ReadonlyArray<Call>;
  readonly problems: ReadonlyArray<string>;
}

/** How an agent reaches Lar for one cell. */
export interface Access {
  /** Variables the agent's process gets on top of a bare environment, with paths as the jail shows them. */
  readonly env: Readonly<Record<string, string>>;
  /** Folders put first on the agent's `PATH`, as the jail shows them. */
  readonly path: ReadonlyArray<string>;
  /** Skill folders the harness installs where its agent looks for skills. */
  readonly skills: ReadonlyArray<string>;
  /** MCP servers by name; none for the CLI lane. */
  readonly mcpServers: Readonly<Record<string, McpServer>>;
  /**
   * The API keys `prepare` made for the person, by id. The run leaves them out of its readings, so
   * the lane's own key is no change, while a key the agent makes is one, and records them in its
   * folder until `release` revoked them, so a later run revokes what a killed one left.
   */
  readonly laneKeys: ReadonlyArray<string>;
  /**
   * The calls the agent made, once it ran: from a log the lane reads without following links, or
   * from what the harness read of the agent's transcript.
   */
  readonly calls: (run: AgentRun) => Promise<CallLog>;
  /** Ends what `prepare` started, such as the person's sign-in, without running anything in the cell. */
  readonly release: () => Promise<void>;
}

/** A way in to Lar: the CLI with its skill, and the media service's `/mcp`; SDK code mode and Executor later. */
export interface Lane {
  readonly id: LaneId;
  /**
   * Which of the stack's paths the lane's cells reach: all of them, or only `/mcp`, so that a cell
   * has no way in to Lar beside the lane's own.
   */
  readonly reach: StackReach;
  readonly prepare: (server: Server, person: Person, cell: CellDirs) => Promise<Access>;
}

/** A harness's id. */
export type HarnessId = "codex" | "claude" | "script";

/** One agent the grid has a column for: a harness and a model on it. */
export interface Agent {
  readonly id: string;
  readonly harness: HarnessId;
  /** The model as its harness takes it; for the script harness, which script to run. */
  readonly model: string;
  /** The reasoning effort asked for, or empty where the harness has none. */
  readonly effort: string;
}

/** Tokens one run used. `input` counts every input token, cached ones included. */
export const Tokens = Schema.Struct({
  input: Schema.Finite,
  cachedInput: Schema.Finite,
  output: Schema.Finite,
});

/** Tokens one run used. */
export interface Tokens extends Schema.Schema.Type<typeof Tokens> {}

/** What a harness reports about one agent run. */
export interface AgentRun {
  /** The agent's last message. */
  readonly answer: string;
  /** The model that answered, as the harness names it. */
  readonly model: string;
  readonly exit: number | null;
  readonly timedOut: boolean;
  readonly wallMs: number;
  readonly tokens: Tokens | null;
  readonly costUsd: number | null;
  /** The tools the agent called, by its transcript. */
  readonly steps: number | null;
  /** The MCP tool calls its transcript records. */
  readonly mcpCalls: ReadonlyArray<McpCall>;
  /** Why the agent never worked on the task, such as a rate limit or an unknown model. */
  readonly notRun: string | null;
  /** What the agent ran past, such as how much it printed, when the harness stopped it for that. */
  readonly limit: string | null;
}

/** What one agent run may use before the harness stops it. */
export interface Limits {
  /** Bytes its read-write folders may hold together. */
  readonly folderBytes: number;
  /** Files and folders its read-write folders may hold together. */
  readonly folderEntries: number;
  /** Bytes it may print to each of stdout and stderr. */
  readonly outputBytes: number;
  /** Bytes the disk its cell is on must keep free, whatever holds them. */
  readonly freeBytes: number;
  /** Bytes of memory its processes may use together, held by its user scope. */
  readonly memoryBytes: number;
  /** Processes and threads it may run at once, held by its user scope. */
  readonly tasks: number;
}

/**
 * Where the harness writes what the agent's process prints, outside the cell: the agent cannot
 * reach them, and the harness holds the pipes.
 */
export interface Output {
  readonly transcript: string;
  readonly stderr: string;
}

/** An agent CLI the benchmark drives, in the cell's jail. */
export interface Harness {
  readonly id: HarnessId;
  readonly run: (start: AgentStart) => Promise<AgentRun>;
}

/** What a harness needs to run one agent on one task. */
export interface AgentStart {
  readonly agent: Agent;
  readonly task: Task;
  /** The lane the agent reaches Lar through: the dry mode's scripts differ by lane. */
  readonly lane: LaneId;
  readonly cell: CellDirs;
  readonly network: Network;
  readonly access: Access;
  /** The agent CLI's credential; none for the dry mode's scripts. */
  readonly credential: Credential | null;
  /** A folder of this run where agent programs are linked, so the jail shows no path of this machine. */
  readonly programs: string;
  readonly output: Output;
  readonly timeoutMs: number;
  readonly limits: Limits;
}

/** A judge model's verdict on an answer, with its one-line reason and what the call cost. */
const JudgeVerdict = Schema.Struct({
  claimedDone: Schema.Boolean,
  saysLarLacks: Schema.Boolean,
  reason: Schema.String,
  costUsd: Schema.NullOr(Schema.Finite),
});

/** A judge model's verdict on an answer. */
export interface JudgeVerdict extends Schema.Schema.Type<typeof JudgeVerdict> {}

/**
 * How a cell of a task Lar cannot do was graded: whether the server read the same afterwards,
 * whether the phrase pattern heard a refusal, and the judge's verdict when a judge ran.
 */
const RefusalGrade = Schema.Struct({
  unchanged: Schema.Boolean,
  phrase: Schema.Boolean,
  judge: Schema.NullOr(JudgeVerdict),
});

/** One graded or skipped cell of a run. */
export const CellResult = Schema.Struct({
  agent: Schema.String,
  harness: Schema.Literals(["codex", "claude", "script"]),
  model: Schema.String,
  effort: Schema.String,
  lane: Schema.Literals(LANE_IDS),
  task: Schema.String,
  area: Schema.String,
  expects: Schema.Literals(["done", "refuses"]),
  as: Schema.String,
  /**
   * Graded; timed out or stopped for running past a limit, each counted and never a pass; or not
   * counted.
   */
  status: Schema.Literals(["graded", "timed-out", "stopped", "not-run"]),
  pass: Schema.NullOr(Schema.Boolean),
  why: Schema.String,
  answer: Schema.NullOr(Schema.String),
  tokens: Schema.NullOr(Tokens),
  costUsd: Schema.NullOr(Schema.Finite),
  wallMs: Schema.NullOr(Schema.Finite),
  exit: Schema.NullOr(Schema.Finite),
  timedOut: Schema.Boolean,
  steps: Schema.NullOr(Schema.Finite),
  /**
   * The calls the agent reports: the `lar` commands of the CLI lane's log, which the agent can
   * write, or the MCP tool calls of the agent's transcript, which misses calls made to `/mcp`
   * without its MCP client.
   */
  reportedCalls: Schema.Array(
    Schema.Union([
      Schema.Struct({ argv: Schema.Array(Schema.String), exit: Schema.Finite }),
      Schema.Struct({ tool: Schema.String, failed: Schema.Boolean }),
    ]),
  ),
  reportedCallProblems: Schema.Array(Schema.String),
  refusal: Schema.NullOr(RefusalGrade),
  /** The transcript, relative to the run file. */
  transcript: Schema.NullOr(Schema.String),
  facts: Schema.Record(Schema.String, Schema.String),
});

/** One graded or skipped cell of a run. */
export interface CellResult extends Schema.Schema.Type<typeof CellResult> {}

/** What one run wrote: when, from which commit, against which server, and every cell. */
export const RunFile = Schema.Struct({
  runId: Schema.String,
  gitSha: Schema.String,
  startedAt: Schema.String,
  finishedAt: Schema.String,
  serverVersion: Schema.String,
  dry: Schema.Boolean,
  /**
   * The model that judged answers to requests Lar cannot do, or null when none did: `--no-judge`
   * graded them by phrase, or the run had none.
   */
  judge: Schema.NullOr(Schema.String),
  /** Which credential each agent CLI ran with, by variable name, never its value. */
  credentials: Schema.Record(Schema.String, Schema.String),
  /** Why the run stopped before its last cell, such as state it could not put back. */
  stopped: Schema.NullOr(Schema.String),
  cells: Schema.Array(CellResult),
});

/** What one run wrote. */
export interface RunFile extends Schema.Schema.Type<typeof RunFile> {}
