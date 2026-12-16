import type { CheckedCommand } from "../check.ts";
import { cliGroups, cliPath, isPaginated, secretsOf } from "../cli.ts";
import type { Emitted, Target } from "../outputs.ts";
import { scriptTypes } from "./sdk.ts";
import { GENERATED_NOTE } from "../note.ts";

const entry = (command: CheckedCommand): string =>
  [
    `cliCommand(coreCommands[${JSON.stringify(command.name)}], {`,
    `path: ${JSON.stringify(cliPath(command))},`,
    `secrets: ${JSON.stringify(secretsOf(command.args))},`,
    `paginated: ${String(isPaginated(command.args))},`,
    "}),",
  ].join("\n");

/** The CLI's generated groups and where each core command sits in them. */
export const cliTarget = (root: string): Target => ({
  root,
  emit: (commands, media) => [
    scriptTypes(commands, media),
    {
      path: "groups.ts",
      text: [
        ...GENERATED_NOTE.map((line) => `// ${line}`),
        "",
        "/** The CLI groups, in help order; a group can have no commands yet. */",
        `export const coreGroups = ${JSON.stringify(cliGroups)} as const;`,
        "",
      ].join("\n"),
    } satisfies Emitted,
    {
      path: "commands.ts",
      text: [
        [
          ...GENERATED_NOTE.map((line) => `// ${line}`),
          "",
          'import { coreCommands } from "@lar-media/tools/generated/commands";',
          "",
          'import { cliCommand } from "../core/command";',
        ].join("\n"),
        [
          "/** Every core command at its CLI path, with the flags its secrets and pages take. */",
          `export const generatedCommands = [\n${commands.map(entry).join("\n")}\n];`,
        ].join("\n"),
      ]
        .join("\n\n")
        .concat("\n"),
    } satisfies Emitted,
  ],
});
