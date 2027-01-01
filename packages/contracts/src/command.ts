import type { Schema } from "effect";

import type { CommandAccess } from "./scopes";

/** Where a media command appears in CLI help. */
export type CommandGroup =
  | "artistArtwork"
  | "libraries"
  | "metadata"
  | "radioDirectory"
  | "subtitles"
  | "backups"
  | "migration"
  | "diagnostics";

/** A Convex function path such as `titles:list`: the module under `convex/`, a colon, and the export. */
export type FunctionPath = `${string}:${string}`;

/** A schema for wire values: no services needed to decode or encode it. */
export type WireSchema = Schema.Codec<unknown>;

/** Arguments are always an object, matching Convex's object argument validators. */
export type ArgsSchema = WireSchema & { readonly fields: Schema.Struct.Fields };

/**
 * What a media command can do: `reads`, `adds`, `edits`, or `deletes`, the most severe it can do,
 * by the rules on `Does` in `@lar-media/commands` (`packages/commands/src/command.ts`), which label
 * the core's commands too. The command generator refuses a label outside them.
 */
export type Does = "reads" | "adds" | "edits" | "deletes";

/**
 * How a secret argument is written where the CLI reads it, in `LAR_ARG_<FIELD>` or on stdin:
 * `text` as it is, or `json` as one JSON value, for a secret with fields of its own.
 */
export type SecretForm = "text" | "json";

/**
 * A command implemented by the media service over HTTP. The SDK sends the caller's core session
 * token as a bearer token; the media service checks the scope with the core.
 */
export interface MediaCommand<Args extends ArgsSchema, Result extends WireSchema> {
  /** One line for CLI help. */
  readonly summary: string;
  readonly group: CommandGroup;
  /** What it can do, judged from its handler, side effects included. */
  readonly does: Does;
  /** Who may call it; the server enforces this on every call. */
  readonly scope: CommandAccess;
  /**
   * Where an agent may run it as a tool (`ToolReach`); anywhere when left out. `household` keeps
   * it from a key used at the guest address.
   */
  readonly tool?: "household" | "never";
  /**
   * Closing the page that waits for it loses nothing a person keeps, such as an import's preview.
   * The web apps ask before a page closes while any other command that changes something waits.
   */
  readonly background?: true;
  /**
   * Required arguments that never travel on the command line, such as a source's credentials, and
   * how each is written. The CLI reads them from the environment or stdin and refuses them as flags
   * and in `--json`.
   */
  readonly secrets?: { readonly [field: string]: SecretForm };
  /**
   * Required arguments that carry a file's bytes in base64, too long for a command line, and the
   * CLI flag that takes the file's path in each one's place.
   */
  readonly files?: { readonly [field: string]: string };
  readonly args: Args;
  readonly result: Result;
  readonly route: { readonly method: "GET" | "POST"; readonly path: `/api/${string}` };
}

/** Any media command. */
export type AnyCommand = MediaCommand<ArgsSchema, WireSchema>;
