import { Match } from "effect";

import type { CheckedMediaCommand } from "../media.ts";
import type { CheckedCommand, Wire } from "../check.ts";
import type { Emitted, Target } from "../outputs.ts";
import { GENERATED_NOTE } from "../note.ts";
import {
  fieldsSchema,
  fieldsType,
  jsonSchemaType,
  sdkFieldsType,
  sdkWireType,
  wireSchema,
  wireType,
} from "../render.ts";

type Node =
  | { readonly kind: "leaf"; readonly command: CheckedCommand }
  | { readonly kind: "branch"; readonly children: ReadonlyMap<string, Node> };

const tree = (commands: ReadonlyArray<CheckedCommand>, depth = 0): Node => ({
  kind: "branch",
  children: new Map(
    [...Map.groupBy(commands, (command) => command.name.split(".")[depth] ?? "")].map(
      ([segment, group]) => {
        const endingHere = group.find((command) => command.name.split(".").length === depth + 1);

        return [
          segment,
          endingHere === undefined ? tree(group, depth + 1) : { kind: "leaf", command: endingHere },
        ];
      },
    ),
  ),
});

const declarationName = (command: CheckedCommand): string => command.name.replaceAll(".", "_");

const typeName = (command: CheckedCommand, suffix: "Args" | "Result"): string =>
  `${command.name
    .split(".")
    .map((segment) => `${segment[0]?.toUpperCase() ?? ""}${segment.slice(1)}`)
    .join("_")}_${suffix}`;

const commandTypes = (command: CheckedCommand): string =>
  [
    `type ${typeName(command, "Args")} = ${sdkFieldsType(command.args)};`,
    `type ${typeName(command, "Result")} = ${sdkWireType(command.result)};`,
  ].join("\n\n");

const declaration = (command: CheckedCommand): string =>
  [
    `const ${declarationName(command)} = ${command.kind}({`,
    `name: ${JSON.stringify(command.name)},`,
    `path: ${JSON.stringify(`${command.module}:${command.exportName}`)},`,
    ...(command.background && command.kind !== "query" ? ["background: true,"] : []),
    `args: ${fieldsSchema(command.args)},`,
    `result: ${wireSchema(command.result)},`,
    `});`,
  ].join("\n");

const commandDoc = (command: CheckedCommand): string =>
  `/** \`${command.name}\` (${command.kind}, ${command.scope}${command.refusesKeys ? ", API keys refused" : ""}): ${command.summary}. */`;

const methods = (
  node: Node,
  leaf: (command: CheckedCommand) => string,
  options: {
    readonly readonly?: boolean;
    readonly docs?: boolean;
    readonly separator?: "," | ";";
  } = {},
): string => {
  const prefix = options.readonly === true ? "readonly " : "";
  const separator = options.separator ?? ",";
  const includeDocs = options.docs ?? true;

  return node.kind === "leaf"
    ? leaf(node.command)
    : `{\n${[...node.children]
        .map(([segment, child]) =>
          child.kind === "leaf"
            ? `${includeDocs ? `${commandDoc(child.command)}\n` : ""}${prefix}${segment}: ${methods(child, leaf, options)}${separator}`
            : `${prefix}${segment}: ${methods(child, leaf, options)}${separator}`,
        )
        .join("\n")}\n}`;
};

const wireHasId = (wire: Wire): boolean =>
  Match.value(wire).pipe(
    Match.discriminatorsExhaustive("kind")({
      string: () => false,
      float64: () => false,
      int64: () => false,
      boolean: () => false,
      null: () => false,
      bytes: () => false,
      id: () => true,
      literal: () => false,
      array: (array) => wireHasId(array.element),
      record: (record) => wireHasId(record.key) || wireHasId(record.value),
      union: (union) => union.members.some(wireHasId),
      object: (object) => object.fields.some((field) => wireHasId(field.wire)),
    }),
  );

const commandsHaveId = (commands: ReadonlyArray<CheckedCommand>): boolean =>
  commands.some(
    (command) => command.args.some((field) => wireHasId(field.wire)) || wireHasId(command.result),
  );

const header = `${GENERATED_NOTE.map((line) => `// ${line}`).join("\n")}\n\n`;

export const scriptTypes = (
  commands: ReadonlyArray<CheckedCommand>,
  media: ReadonlyArray<CheckedMediaCommand>,
): Emitted => ({
  path: "sdk.d.ts",
  text: [
    header,
    "export type Id<Table extends string> = string & { readonly __table: Table };",
    "",
    "type Call<Args, Result> = (...params: {} extends Args ? [args?: Args] : [args: Args]) => Promise<Result>;",
    "",
    "type Json = null | boolean | number | string | Json[] | { [key: string]: Json };",
    "",
    "interface Media {",
    ...media.map(
      (command) =>
        `run(name: ${JSON.stringify(command.name.slice("media.".length))}, args: ${jsonSchemaType(command.args)}): Promise<${jsonSchemaType(command.result)}>;`,
    ),
    "}",
    "",
    `export type Lar = { media: Media } & ${methods(tree(commands), (command) => `Call<${fieldsType(command.args)}, ${wireType(command.result)}>`)};`,
    "",
    "/** Preview. Run a script with one API-key session or the CLI's saved sign-in. */",
    "export declare function withLar<A>(run: (lar: Lar) => Promise<A>): Promise<A>;",
  ].join("\n"),
});

const commandsFile = (commands: ReadonlyArray<CheckedCommand>): Emitted => {
  const kinds = [...new Set(commands.map((command) => command.kind))].toSorted();
  const hasQuery = kinds.includes("query");
  const hasCall = kinds.includes("mutation") || kinds.includes("action");

  const typeImports = [
    "EffectBuilder",
    ...(hasCall ? ["EffectCall"] : []),
    ...(hasQuery ? ["EffectQuery"] : []),
    ...(commandsHaveId(commands) ? ["Id"] : []),
    "PromiseBuilder",
    ...(hasCall ? ["PromiseCall"] : []),
    ...(hasQuery ? ["PromiseQuery"] : []),
  ];

  const commandTree = tree(commands);

  const effectInterface = methods(
    commandTree,
    (command) =>
      `${command.kind === "query" ? "EffectQuery" : "EffectCall"}<${typeName(command, "Args")}, ${typeName(command, "Result")}>`,
    { readonly: true, docs: true, separator: ";" },
  );

  const promiseInterface = methods(
    commandTree,
    (command) =>
      `${command.kind === "query" ? "PromiseQuery" : "PromiseCall"}<${typeName(command, "Args")}, ${typeName(command, "Result")}>`,
    { readonly: true, docs: true, separator: ";" },
  );

  const root = methods(
    commandTree,
    (command) => `method.${command.kind}(${declarationName(command)})`,
    { docs: false },
  );

  return {
    path: "commands.ts",
    text: [
      [
        `${header}import { Schema } from "effect";`,
        "",
        `import { ${kinds.join(", ")} } from "../command";`,
        `import type { ${typeImports.join(", ")} } from "../command";`,
      ].join("\n"),
      commands.map(commandTypes).join("\n\n"),
      [
        "/**",
        " * Every command as an Effect method, nested by name: `core.server.info` is",
        " * `platform.core.server.info()`.",
        " */",
        `export interface EffectMethods ${effectInterface}`,
      ].join("\n"),
      [
        "/** Every command as a Promise method, nested by name as `EffectMethods` is. */",
        `export interface PromiseMethods ${promiseInterface}`,
      ].join("\n"),
      commands.map(declaration).join("\n\n"),
      [
        "/**",
        " * Every command as an Effect method, nested by name: `core.server.info` is",
        " * `platform.core.server.info()`.",
        " */",
        `export const effectMethods = (method: EffectBuilder): EffectMethods => (${root});`,
      ].join("\n"),
      [
        "/** Every command as a Promise method, nested by name as `effectMethods` is. */",
        `export const promiseMethods = (method: PromiseBuilder): PromiseMethods => (${root});`,
      ].join("\n"),
    ]
      .join("\n\n")
      .concat("\n"),
  };
};

/**
 * The SDK's commands: a private declaration per command with the Convex function it calls and
 * Effect schemas for its arguments and result, and a method tree per entry point that gives each
 * one a method at its name's path, so `core.server.info` is `platform.core.server.info()`.
 */
export const sdkTarget = (root: string): Target => ({
  root,
  emit: (commands) => [commandsFile(commands)],
});
