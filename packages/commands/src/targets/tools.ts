import type { CheckedCommand } from "../check.ts";
import type { Emitted, Target } from "../outputs.ts";
import { GENERATED_NOTE } from "../note.ts";
import { fieldsSchema, wireSchema } from "../render.ts";

const entry = (command: CheckedCommand): string =>
  [
    `${JSON.stringify(command.name)}: coreCommand({`,
    `name: ${JSON.stringify(command.name)},`,
    `kind: ${JSON.stringify(command.kind)},`,
    `does: ${JSON.stringify(command.does)},`,
    `scope: ${JSON.stringify(command.scope)},`,
    `refusesKeys: ${String(command.refusesKeys)},`,
    `tool: ${JSON.stringify(command.tool)},`,
    `summary: ${JSON.stringify(command.summary)},`,
    `args: ${fieldsSchema(command.args)},`,
    `result: ${wireSchema(command.result)},`,
    `method: (platform) => platform.${command.name},`,
    "}),",
  ].join("\n");

/**
 * The core's commands as `@lar-media/tools` runs them, keyed by name: what `lar call`, the CLI's
 * paths, and the agent tools all run.
 */
export const toolsTarget = (root: string): Target => ({
  root,
  emit: (commands) => [
    {
      path: "commands.ts",
      text: [
        [
          ...GENERATED_NOTE.map((line) => `// ${line}`),
          "",
          'import { Schema } from "effect";',
          "",
          'import { coreCommand } from "../command";',
        ].join("\n"),
        [
          "/** Every core command of the command list, with its schemas and SDK method, by name. */",
          `export const coreCommands = {\n${commands.map(entry).join("\n")}\n};`,
        ].join("\n"),
      ]
        .join("\n\n")
        .concat("\n"),
    } satisfies Emitted,
  ],
});
