/**
 * A command of the one command list as something to run by name: the core's commands, which the
 * generator writes into `generated/commands.ts`, and the media service's, which
 * `@lar-media/contracts` declares. `lar call` and the agent tools run both through `prepare`, which
 * decodes the arguments with the command's own schema, and the answer is the result encoded as
 * JSON with its own schema.
 */
import type { Does } from "@lar-media/contracts/command";
import type { ToolReach } from "@lar-media/contracts/command-access";
import type { ListedMediaCommand } from "@lar-media/contracts/media-commands";
import type { Platform } from "@lar-media/sdk/effect";
import { MediaRoutes, ProtocolError } from "@lar-media/sdk/effect";
import { Effect, Schema, SchemaAST } from "effect";

/** How the core runs a command; every media command runs once, as an action. */
export type CommandKind = "query" | "mutation" | "action";

/**
 * The session a command runs as: on the core through the SDK's platform client, and on the media
 * service beside it with the same session's token.
 */
export interface Session {
  readonly platform: Platform.Interface;
  /** The media service's base URL, where a `media.*` command goes. */
  readonly mediaUrl: string;
}

/**
 * A command with its arguments decoded, ready to run as one session. It answers the result
 * encoded as JSON, or fails as the SDK's call failed: a refusal, an unreachable server, an answer
 * that does not match the result schema, or a stored session that could not be read or saved.
 */
export type Call = (session: Session) => Effect.Effect<Schema.Json, MediaRoutes.MediaRouteError>;

/** A command of the one command list, the core's or the media service's. */
export interface Command {
  /** The command list's name, such as `music.playlists.create` or `media.backups.restore`. */
  readonly name: string;
  readonly kind: CommandKind;
  readonly does: Does;
  /** The scope it needs: `public`, `signed-in`, or a credential scope such as `music:edit`. */
  readonly scope: string;
  /** Whether a session an API key signed in is refused even when it holds the scope. */
  readonly refusesKeys: boolean;
  /** Where an agent may run it as a tool: `anywhere`, `household`, or `never`. */
  readonly tool: ToolReach;
  /** One line, without a closing stop. */
  readonly summary: string;
  /** The arguments as they travel: a JSON object. */
  readonly args: Schema.Top;
  readonly result: Schema.Top;
  /** Decodes wire arguments with `args`, failing with the schema's issue, into the call. */
  readonly prepare: (wire: Schema.JsonObject) => Effect.Effect<Call, Schema.SchemaError>;
}

/** A core command as the generator writes it, with the SDK method that runs it. */
interface CoreSpec<Args, Result> {
  readonly name: string;
  readonly kind: CommandKind;
  readonly does: Does;
  readonly scope: string;
  readonly refusesKeys: boolean;
  readonly tool: ToolReach;
  readonly summary: string;
  readonly args: Schema.Codec<Args, Schema.JsonObject>;
  readonly result: Schema.Codec<Result, unknown>;
  readonly method: (
    platform: Platform.Interface,
  ) => (args: Args) => Effect.Effect<Result, Platform.PlatformError>;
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

/**
 * A core command from its generated spec. Type inference ties the spec's schemas to its SDK
 * method, so the two cannot disagree.
 */
export const coreCommand = <Args, Result>(spec: CoreSpec<Args, Result>): Command => {
  const encoded = encoderOf(spec.name, spec.result);

  return {
    name: spec.name,
    kind: spec.kind,
    does: spec.does,
    scope: spec.scope,
    refusesKeys: spec.refusesKeys,
    tool: spec.tool,
    summary: spec.summary,
    args: spec.args,
    result: spec.result,
    prepare: (wire) =>
      Effect.map(
        Schema.decodeEffect(spec.args)(wire, { errors: "all" }),
        (args): Call =>
          (session) =>
            spec.method(session.platform)(args).pipe(Effect.flatMap(encoded)),
      ),
  };
};

/**
 * A media command of the one list, as `@lar-media/contracts` lists it. Its arguments decode from
 * JSON as the media service decodes its request body, and it runs on the media service through
 * the SDK with the session's token, under the session's refusal rule, which checks the answer
 * against the result schema.
 */
export const mediaCommand = (listed: ListedMediaCommand): Command => {
  const { command } = listed;
  const args = Schema.toCodecJson(command.args);
  const encoded = encoderOf(listed.name, command.result);

  return {
    name: listed.name,
    kind: listed.kind,
    does: listed.does,
    scope: listed.scope,
    refusesKeys: listed.refusesKeys,
    tool: listed.tool,
    summary: listed.summary,
    args,
    result: command.result,
    prepare: (wire) =>
      Effect.map(
        Schema.decodeEffect(args)(wire, { errors: "all" }),
        (decoded): Call =>
          (session) =>
            session.platform.session
              .refreshOnRefusal((token) =>
                MediaRoutes.runCommand(
                  { url: session.mediaUrl, bearer: Effect.succeed(token) },
                  listed.name,
                  command,
                  decoded,
                ),
              )
              .pipe(Effect.flatMap(encoded)),
      ),
  };
};

const toJson = Schema.decodeUnknownSync(Schema.Json);

const dialect = "https://json-schema.org/draft/2020-12/schema";

/**
 * A command's wire arguments as JSON Schema (draft 2020-12), which `lar commands` prints and an
 * MCP tool takes as its input schema. Effect describes an empty struct as "anything but null";
 * agents read it better as an object with no properties, which is what an empty call sends.
 */
export const argsJsonSchema = (args: Schema.Top): Schema.Json => {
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
