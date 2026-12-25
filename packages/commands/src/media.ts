import type { ToolReach } from "@lar-media/contracts/command-access";
import type { ListedFile, ListedMediaCommand } from "@lar-media/contracts/media-commands";
import { Schema } from "effect";
import type { JsonSchema } from "effect";

import type { CommandKind, Does } from "./command.ts";
import type { Scope } from "./scopes.ts";

/** A JSON Schema with the definitions its references point into. */
export interface JsonSchemaDocument {
  readonly schema: JsonSchema.JsonSchema;
  readonly definitions: JsonSchema.Definitions;
}

/** A media command's secret argument as the generator receives it. */
export interface MediaSecretDeclaration {
  readonly field?: string;
  readonly variable?: string;
  readonly stdin?: boolean;
  readonly json?: boolean;
}

/** A secret argument of a media command that passed `checkMedia`. */
export interface MediaSecret {
  readonly field: string;
  /** By the rule core secrets follow: `credentials` is `LAR_ARG_CREDENTIALS`. */
  readonly variable: string;
  /** It may also come piped on stdin. */
  readonly stdin: boolean;
  /** Its variable or stdin holds one JSON value. */
  readonly json: boolean;
}

/**
 * A media service command as the generator receives it. The media service declares its commands
 * with Effect Schemas in `@lar-media/contracts`, which lists each as the one command list shows it
 * (`listedMediaCommands`); the generator reads their arguments and results as JSON Schema. Node
 * strips types without checking them when it runs the generator, so `checkMedia` trusts none of
 * these fields.
 */
export interface MediaDeclaration {
  readonly name: string;
  readonly kind?: string;
  readonly does?: string;
  readonly scope?: string;
  readonly refusesKeys?: boolean;
  /** Where an agent may run it as a tool, as declared: left out (or undefined) for anywhere. */
  readonly tool?: string | undefined;
  readonly summary?: string;
  readonly secrets?: ReadonlyArray<MediaSecretDeclaration>;
  readonly files?: ReadonlyArray<ListedFile>;
  readonly args: JsonSchemaDocument;
  readonly result: JsonSchemaDocument;
}

/** A media declaration that passed `checkMedia`. */
export interface CheckedMediaCommand {
  /** Such as `media.backups.restore`. */
  readonly name: string;
  readonly kind: CommandKind;
  readonly does: Does;
  readonly scope: Scope;
  readonly refusesKeys: boolean;
  /** Where an agent may run it as a tool (`ToolReach`). */
  readonly tool: ToolReach;
  readonly summary: string;
  readonly secrets: ReadonlyArray<MediaSecret>;
  readonly files: ReadonlyArray<ListedFile>;
  readonly args: JsonSchemaDocument;
  readonly result: JsonSchemaDocument;
}

/** An Effect Schema's JSON form as JSON Schema, which a media command sends or answers. */
export const jsonSchemaDocumentOf = (schema: Schema.Top): JsonSchemaDocument => {
  const { schema: root, definitions } = Schema.toJsonSchemaDocument(Schema.toCodecJson(schema));

  return { schema: root, definitions };
};

/** A listed media command as the generator reads it: its wire arguments and result as JSON Schema. */
export const mediaDeclarationOf = (listed: ListedMediaCommand): MediaDeclaration => ({
  name: listed.name,
  kind: listed.kind,
  does: listed.does,
  scope: listed.scope,
  refusesKeys: listed.refusesKeys,
  tool: listed.command.tool,
  summary: listed.summary,
  secrets: listed.secrets,
  files: listed.files,
  args: jsonSchemaDocumentOf(listed.command.args),
  result: jsonSchemaDocumentOf(listed.command.result),
});
