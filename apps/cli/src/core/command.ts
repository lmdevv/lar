import type { ParseArgsOptionsConfig } from "node:util";

import type { Does } from "@lar-media/contracts/command";
import type { ListedMediaCommand } from "@lar-media/contracts/media-commands";
import type { CallError, Platform } from "@lar-media/sdk/effect";
import { MediaRoutes, ProtocolError } from "@lar-media/sdk/effect";
import { Config, Effect, Match, Option, Redacted, Schema, SchemaAST } from "effect";

import { ExitCode } from "../cli-errors";
import type { ConfigFileError, NotLoggedIn, UsageError } from "../cli-errors";
import type { Connection } from "../config";
import type { FlagSet, FlagSpec, WireArgs } from "../flags";
import {
  buildArgs,
  deriveFlags,
  FlagType,
  flagTypeLabel,
  flagUsage,
  withoutFields,
} from "../flags";
import type { Invocation, ShortcutCommand } from "../invocation";
import { secretGiven, stringFlag, usage } from "../invocation";
import type { coreGroups } from "../generated/groups";

/** Two columns of help, the left padded to one width up to 48 characters. */
export const pad = (rows: ReadonlyArray<readonly [string, string]>): ReadonlyArray<string> => {
  const width = Math.min(48, Math.max(0, ...rows.map(([left]) => left.length)));

  return rows.map(([left, right]) =>
    left.length > width
      ? `  ${left}\n  ${"".padEnd(width)}  ${right}`
      : `  ${left.padEnd(width)}  ${right}`,
  );
};

/** The help line listing every exit code. */
export const exitCodeLine = `Exit codes: ${Object.entries(ExitCode)
  .map(([name, code]) => `${String(code)} ${name}`)
  .join(", ")}.`;

/** How a positional reads in a synopsis: `<user-id>`, `<admin|member>`. */
const positionalUsage = (spec: FlagSpec): string =>
  FlagType.$match(spec.type, {
    List: () => `<${spec.flag}...>`,
    Choice: ({ choices }) => `<${choices.join("|")}>`,
    Text: () => `<${spec.flag}>`,
    Number: () => `<${spec.flag}>`,
    Boolean: () => `<${spec.flag}>`,
    Json: () => `<${spec.flag}>`,
  });

/** How a flag reads in a synopsis: `[--role <admin|member>]` when optional. */
const synopsisPart = (spec: FlagSpec): string => {
  if (!spec.required) return `[${flagUsage(spec)}]`;

  return FlagType.$is("Boolean")(spec.type) ? `(${flagUsage(spec)})` : flagUsage(spec);
};

/** Whether a flag is required, and how a list is given. */
const flagNote = (spec: FlagSpec): string =>
  [
    spec.required ? "required" : "optional",
    ...(FlagType.$is("List")(spec.type) ? ["repeat the flag or separate values with commas"] : []),
  ].join("; ");

/** A hand-written command's synopsis, after `lar`. */
export const shortcutSynopsis = (command: ShortcutCommand): string =>
  command.usage.length === 0 ? command.path : `${command.path} ${command.usage}`;

/** Help for a hand-written command: its synopsis, its summary, and what it does. */
export const shortcutHelp = (command: ShortcutCommand): string =>
  [
    `Usage: lar ${shortcutSynopsis(command)}`,
    "",
    `${command.summary}.`,
    "",
    `Command lar ${command.path} (shortcut, ${command.does}), written in the CLI.`,
    "",
    exitCodeLine,
  ].join("\n");

const toJson = Schema.decodeUnknownSync(Schema.Json);

const dialect = "https://json-schema.org/draft/2020-12/schema";

/**
 * The wire arguments as JSON Schema. Effect describes an empty struct as "anything but null";
 * agents read it better as an object with no properties, which is what the CLI sends.
 */
const argsJsonSchema = (args: Schema.Top): Schema.Json => {
  const ast = SchemaAST.toEncoded(args.ast);

  if (
    SchemaAST.isObjects(ast) &&
    ast.propertySignatures.length === 0 &&
    ast.indexSignatures.length === 0
  ) {
    return { $schema: dialect, type: "object", properties: {} };
  }

  const document = Schema.toJsonSchemaDocument(args);

  return toJson(
    Object.keys(document.definitions).length === 0
      ? { $schema: dialect, ...document.schema }
      : { $schema: dialect, ...document.schema, $defs: document.definitions },
  );
};

/** A generated command's group word. */
export type CoreGroup = (typeof coreGroups)[number];

/** Where a listed command belongs: a core group, or `media` for the media service's commands. */
export type ListedGroup = CoreGroup | "media";

interface Secret {
  readonly field: string;
  readonly variable: string;
  /** Null clears the field and reveals nothing, so it may come in `--json`. */
  readonly clearable?: true;
  /** Left out when its variable does not give it. */
  readonly optional?: true;
  /** It may also come piped on stdin, by the rule `@lar-media/commands` writes into each command. */
  readonly stdin?: true;
  /** Its value is one JSON value, such as an object, parsed before the arguments decode. */
  readonly json?: true;
}

type Kind = "query" | "mutation" | "action";

interface Spec<Args, Result> {
  readonly name: string;
  readonly path: readonly [CoreGroup, ...Array<string>];
  readonly kind: Kind;
  readonly does: Does;
  readonly scope: string;
  readonly refusesKeys: boolean;
  readonly summary: string;
  readonly secrets: ReadonlyArray<Secret>;
  readonly paginated: boolean;
  readonly args: Schema.Codec<Args, WireArgs>;
  readonly result: Schema.Codec<Result, unknown>;
  readonly method: (
    platform: Platform.Interface,
  ) => (args: Args) => Effect.Effect<Result, Platform.PlatformError>;
}

/** A hand-written command in a core group. */
export interface CoreShortcut extends ShortcutCommand {
  readonly group: CoreGroup;
}

/** The hand-written command at `lar <group> <words>`. */
export const coreShortcut = (
  group: CoreGroup,
  words: string,
  command: Omit<CoreShortcut, "group" | "path">,
): CoreShortcut => ({ ...command, group, path: `${group} ${words}` });

/** Runs a command's decoded arguments over the connection, answering its result as JSON. */
type Call = (
  connection: Connection,
) => Effect.Effect<Schema.Json, CallError | ConfigFileError | NotLoggedIn>;

/**
 * A command of the one command list, the core's or the media service's, as the router, help,
 * `lar commands`, and `lar call` see it. Each decodes its arguments with its own schema in
 * `prepare` and answers its result encoded as JSON with its own schema.
 */
export interface ListedCommand {
  /** The command list's name, such as `core.accounts.users.list`, which `lar call` takes. */
  readonly name: string;
  /**
   * The words after `lar` that run it, such as `admin users list`, or `call media.backups.restore`
   * for a media command, which has no words of its own.
   */
  readonly path: string;
  readonly group: ListedGroup;
  readonly kind: Kind;
  readonly does: Does;
  readonly scope: string;
  readonly refusesKeys: boolean;
  readonly summary: string;
  readonly secrets: ReadonlyArray<Secret>;
  readonly paginated: boolean;
  readonly args: Schema.Top;
  readonly result: Schema.Top;
  /** Decodes wire arguments, failing with the schema's issue, into the call that runs them. */
  readonly prepare: (wire: WireArgs) => Effect.Effect<Call, Schema.SchemaError>;
}

/** Encodes a command's result as JSON with its result schema. */
const encoderOf =
  <Result>(name: string, schema: Schema.Codec<Result, unknown>) =>
  (result: Result): Effect.Effect<Schema.Json, ProtocolError> =>
    Schema.encodeUnknownEffect(Schema.toCodecJson(schema))(result).pipe(
      Effect.mapError(
        (cause) =>
          new ProtocolError({
            operation: name,
            message: `Protocol error in ${name}: the result could not be printed as JSON`,
            cause,
          }),
      ),
    );

/** A generated command from its spec. */
export const coreCommand = <Args, Result>(spec: Spec<Args, Result>): ListedCommand => {
  const encoded = encoderOf(spec.name, spec.result);

  return {
    name: spec.name,
    path: spec.path.join(" "),
    group: spec.path[0],
    kind: spec.kind,
    does: spec.does,
    scope: spec.scope,
    refusesKeys: spec.refusesKeys,
    summary: spec.summary,
    secrets: spec.secrets,
    paginated: spec.paginated,
    args: spec.args,
    result: spec.result,
    prepare: (wire) =>
      Effect.map(
        Schema.decodeEffect(spec.args)(wire, { errors: "all" }),
        (args): Call =>
          (connection) =>
            connection.signedIn(
              spec.method(connection.platform)(args).pipe(Effect.flatMap(encoded)),
            ),
      ),
  };
};

/**
 * A media command of the one list, as `@lar-media/contracts` lists it. Its arguments decode from
 * JSON as the media service decodes its request body, and it runs on the media service through the
 * SDK, which checks the answer against the result schema.
 */
export const mediaCommand = (listed: ListedMediaCommand): ListedCommand => {
  const { command } = listed;
  const args = Schema.toCodecJson(command.args);
  const encoded = encoderOf(listed.name, command.result);

  return {
    name: listed.name,
    path: `call ${listed.name}`,
    group: "media",
    kind: listed.kind,
    does: listed.does,
    scope: listed.scope,
    refusesKeys: listed.refusesKeys,
    summary: listed.summary,
    secrets: listed.secrets,
    paginated: false,
    args,
    result: command.result,
    prepare: (wire) =>
      Effect.map(
        Schema.decodeEffect(args)(wire, { errors: "all" }),
        (decoded): Call =>
          (connection) =>
            connection
              .media((routes) => MediaRoutes.runCommand(routes, listed.name, command, decoded))
              .pipe(Effect.flatMap(encoded)),
      ),
  };
};

const DEFAULT_LIMIT = 100;

/** The flags a paginated command takes in place of `--pagination-opts`. */
export const pageOptions: ParseArgsOptionsConfig = {
  limit: { type: "string" },
  cursor: { type: "string" },
};

/** The command's flags: its arguments without its secrets and, when paginated, its page options. */
export const flagsOf = (command: ListedCommand): FlagSet =>
  withoutFields(
    deriveFlags(command.args),
    new Set([
      ...command.secrets.map((secret) => secret.field),
      ...(command.paginated ? ["paginationOpts"] : []),
    ]),
  );

const limitOf = (invocation: Invocation): Effect.Effect<Option.Option<number>, UsageError> =>
  Option.match(stringFlag(invocation.tokens, "limit"), {
    onNone: () => Effect.succeedNone,
    onSome: (raw) => {
      const limit = Number(raw);

      return Number.isInteger(limit) && limit > 0
        ? Effect.succeedSome(limit)
        : Effect.fail(usage(invocation, `--limit expects a positive integer, got "${raw}"`));
    },
  });

const isJsonObject = Schema.is(Schema.JsonObject);

/** The page to ask for: `--json`'s, else the first 100, with `--limit` and `--cursor` over it. */
const pageOf = Effect.fn("Core.page")(function* (invocation: Invocation, given: WireArgs) {
  const fromJson = given["paginationOpts"];
  const base = isJsonObject(fromJson) ? fromJson : { numItems: DEFAULT_LIMIT, cursor: null };
  const limit = yield* limitOf(invocation);
  const cursor = stringFlag(invocation.tokens, "cursor");

  const paginationOpts: WireArgs = Object.fromEntries([
    ...Object.entries(base),
    ...Option.toArray(Option.map(limit, (numItems) => ["numItems", numItems] as const)),
    ...Option.toArray(Option.map(cursor, (after) => ["cursor", after] as const)),
  ]);

  return paginationOpts;
});

const required = (
  invocation: Invocation,
  secret: Secret,
  given: Option.Option<Redacted.Redacted>,
  missing: string,
): Effect.Effect<Option.Option<Redacted.Redacted>, UsageError> =>
  Option.isSome(given) || secret.optional === true
    ? Effect.succeed(given)
    : Effect.fail(usage(invocation, missing));

const stdinSecret = (command: ListedCommand): Secret | undefined =>
  command.secrets.find((secret) => secret.stdin === true);

const secretOf = (
  invocation: Invocation,
  secret: Secret,
  fromStdin: "allowed" | "never",
): Effect.Effect<Option.Option<Redacted.Redacted>, UsageError | ConfigFileError> =>
  fromStdin === "allowed"
    ? Effect.flatMap(secretGiven(invocation, secret.variable, secret.field), (given) =>
        required(
          invocation,
          secret,
          given,
          process.stdin.isTTY
            ? `Pipe the ${secret.field} on stdin or set ${secret.variable}`
            : `The ${secret.field} on stdin is empty`,
        ),
      )
    : Config.option(Config.Redacted(secret.variable)).pipe(
        Effect.orElseSucceed(() => Option.none<Redacted.Redacted>()),
        Effect.filterOrFail(
          (value) =>
            Option.match(value, {
              onNone: () => true,
              onSome: (each) => Redacted.value(each).trim().length > 0,
            }),
          () => usage(invocation, `${secret.variable} is set but empty`),
        ),
        Effect.flatMap((given) =>
          required(invocation, secret, given, `Set ${secret.variable} to the ${secret.field}`),
        ),
      );

const parseJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));

/** A secret's wire value: its text, or the JSON value it holds, which the command then decodes. */
const wireSecret = (
  invocation: Invocation,
  secret: Secret,
  given: Redacted.Redacted,
): Effect.Effect<Schema.Json, UsageError> =>
  secret.json === true
    ? parseJson(Redacted.value(given)).pipe(
        Effect.mapError(() =>
          usage(invocation, `The ${secret.field} in ${secret.variable} or on stdin is not JSON`),
        ),
      )
    : Effect.succeed(Redacted.value(given));

/** The wire arguments of an invocation, refusing a secret given in `--json`. */
export const wireArgsOf = Effect.fn("Core.wireArgs")(function* (
  command: ListedCommand,
  invocation: Invocation,
) {
  const flags = flagsOf(command);
  const given = yield* Effect.fromResult(buildArgs(flags, invocation.tokens, command.path));

  const clears = (secret: Secret) => secret.clearable === true && given[secret.field] === null;

  const leaked = command.secrets.find(
    (secret) => given[secret.field] !== undefined && !clears(secret),
  );

  if (leaked !== undefined) {
    return yield* usage(
      invocation,
      `Pass ${leaked.field} in ${leaked.variable}${stdinSecret(command) === undefined ? "" : " or on stdin"}, never on the command line`,
    );
  }

  const page: ReadonlyArray<readonly [string, WireArgs]> = command.paginated
    ? [["paginationOpts", yield* pageOf(invocation, given)]]
    : [];

  const secrets = yield* Effect.forEach(
    command.secrets.filter((secret) => !clears(secret)),
    (secret) =>
      Effect.flatMap(
        secretOf(invocation, secret, stdinSecret(command) === secret ? "allowed" : "never"),
        (value) =>
          Option.match(value, {
            onNone: () => Effect.succeed([]),
            onSome: (each) =>
              Effect.map(wireSecret(invocation, secret, each), (wire) => [
                [secret.field, wire] as const,
              ]),
          }),
      ),
  );

  const wire: WireArgs = Object.fromEntries([...Object.entries(given), ...page, ...secrets.flat()]);

  return wire;
});

const synopsis = (command: ListedCommand): string => {
  const { flags, positional } = flagsOf(command);

  const parts = flags.map((spec) =>
    spec === positional ? positionalUsage(spec) : synopsisPart(spec),
  );

  const page = command.paginated ? ["[--limit <int>]", "[--cursor <text>]"] : [];

  return ["lar", command.path, ...parts, ...page].join(" ");
};

const access = (command: ListedCommand): string =>
  [
    Match.value(command.scope).pipe(
      Match.when("public", () => "no sign-in needed"),
      Match.when("signed-in", () => "any session"),
      Match.orElse((scope) => `scope ${scope}`),
    ),
    ...(command.refusesKeys ? ["API keys refused"] : []),
  ].join(", ");

const secretLine = (command: ListedCommand): ReadonlyArray<string> =>
  command.secrets.length === 0
    ? []
    : [
        `${command.secrets
          .map(
            (secret) =>
              `The ${secret.field} comes from ${secret.variable}${secret.json === true ? " as JSON" : ""}`,
          )
          .join("; ")}${stdinSecret(command) === undefined ? "" : ", or stdin when piped"}.`,
      ];

/** `lar admin users create --help`. */
export const commandHelp = (command: ListedCommand): string => {
  const { flags, positional } = flagsOf(command);

  return [
    `Usage: ${synopsis(command)}`,
    "",
    `${command.summary}.`,
    "",
    `Command ${command.name} (${command.kind}, ${command.does}, ${access(command)}), on the ${command.group === "media" ? "media service" : "core server"}.`,
    ...(positional === null
      ? []
      : [`The ${positionalUsage(positional)} argument fills --${positional.flag}.`]),
    ...secretLine(command),
    "",
    "Flags",
    ...pad([
      ...flags.map((spec) => [flagUsage(spec), flagNote(spec)] as const),
      ...(command.paginated
        ? ([
            ["--limit <int>", `How many to list (default ${String(DEFAULT_LIMIT)})`],
            ["--cursor <text>", "Where to continue: the continueCursor of the previous page"],
          ] as const)
        : []),
      ["--json <object>", "Arguments as one JSON object; flags override its fields"],
    ]),
    "",
    exitCodeLine,
  ].join("\n");
};

/**
 * One entry of `lar commands`, with the variables its secrets come from. A type alias so it
 * stays assignable to JSON.
 */
export type CatalogEntry = {
  readonly name: string;
  readonly command: string;
  readonly synopsis: string;
  readonly group: ListedGroup;
  readonly kind: Kind | "shortcut";
  readonly does: Does;
  readonly scope: string;
  /** Whether a session signed in with an API key is refused. */
  readonly refusesKeys: boolean;
  readonly summary: string;
  readonly positional: string | null;
  readonly flags: ReadonlyArray<{
    readonly flag: string;
    readonly field: string;
    readonly type: string;
    readonly required: boolean;
  }>;
  /** JSON Schema (draft 2020-12) of the wire arguments; `--json` accepts a matching object. */
  readonly args: Schema.Json;
  readonly secrets: ReadonlyArray<Secret>;
};

/** The command's `lar commands` entry. */
export const catalogEntry = (command: ListedCommand): CatalogEntry => {
  const { flags, positional } = flagsOf(command);

  return {
    name: command.name,
    command: `lar ${command.path}`,
    synopsis: synopsis(command),
    group: command.group,
    kind: command.kind,
    does: command.does,
    scope: command.scope,
    refusesKeys: command.refusesKeys,
    summary: command.summary,
    positional: positional === null ? null : `--${positional.flag}`,
    flags: [
      ...flags.map((spec) => ({
        flag: `--${spec.flag}`,
        field: spec.key,
        type: flagTypeLabel(spec),
        required: spec.required,
      })),
      ...(command.paginated
        ? [
            { flag: "--limit", field: "paginationOpts.numItems", type: "int", required: false },
            { flag: "--cursor", field: "paginationOpts.cursor", type: "text", required: false },
          ]
        : []),
    ],
    args: argsJsonSchema(command.args),
    secrets: command.secrets,
  };
};
