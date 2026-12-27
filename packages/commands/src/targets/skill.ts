import type { ToolReach } from "@lar-media/contracts/command-access";
import { Match } from "effect";

import type { CheckedCommand } from "../check.ts";
import { cliPath, isPaginated, secretsOf } from "../cli.ts";
import type { Domain } from "../command.ts";
import type { CheckedMediaCommand } from "../media.ts";
import type { Emitted, Target } from "../outputs.ts";
import { fieldsType, jsonSchemaType, wireType } from "../render.ts";
import { GENERATED_MARK, GENERATED_NOTE } from "../note.ts";

const TITLES = {
  core: "Core",
  movies: "Movies",
  music: "Music",
  photos: "Photos",
} as const satisfies { readonly [D in Domain]: string };

/** Inline code that holds any text, backticks included, as CommonMark reads it. */
const codeSpan = (text: string): string => {
  const longest = Math.max(0, ...(text.match(/`+/gu) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);

  return longest === 0 ? `${fence}${text}${fence}` : `${fence} ${text} ${fence}`;
};

/** Where an agent may run a command as a tool, when that is not anywhere its scope allows. */
const toolLine = (tool: ToolReach): ReadonlyArray<string> =>
  Match.value(tool).pipe(
    Match.when("anywhere", () => []),
    Match.when("household", () => ["- Agent tool: only at the household's address"]),
    Match.when("never", () => ["- Agent tool: never"]),
    Match.exhaustive,
  );

const entry = (command: CheckedCommand): string =>
  [
    `## ${codeSpan(command.name)}`,
    `${command.summary}.`,
    [
      `- CLI: ${codeSpan(`lar ${cliPath(command).join(" ")}`)}`,
      `- Kind: ${command.kind}`,
      `- Does: ${command.does}`,
      `- Scope: ${command.scope}`,
      ...(command.refusesKeys ? ["- API keys: refused"] : []),
      ...toolLine(command.tool),
      `- Arguments: ${command.args.length === 0 ? "none" : codeSpan(fieldsType(command.args))}`,
      ...secretsOf(command.args).map(
        (secret) =>
          `- Secret: ${codeSpan(secret.field)} from ${codeSpan(secret.variable)}${secret.stdin === true ? " or stdin" : ""}, never a flag${secret.optional === true ? "; leave it unset to omit it" : ""}${secret.clearable === true ? `; \`--json '{"${secret.field}":null}'\` clears it` : ""}`,
      ),
      ...(isPaginated(command.args)
        ? ["- Pages: `--limit <n>` (default 100) and `--cursor <continueCursor>`"]
        : []),
      `- Result: ${codeSpan(wireType(command.result))}`,
    ].join("\n"),
  ].join("\n\n");

const reference = (domain: Domain, commands: ReadonlyArray<CheckedCommand>): Emitted => ({
  path: `${domain}.md`,
  text: [
    `<!-- ${GENERATED_NOTE.join(" ")} -->`,
    `# ${TITLES[domain]} commands`,
    ...commands.map(entry),
  ]
    .join("\n\n")
    .concat("\n"),
});

const mediaEntry = (command: CheckedMediaCommand): string =>
  [
    `## ${codeSpan(command.name)}`,
    `${command.summary}.`,
    [
      `- CLI: ${codeSpan(`lar call ${command.name}`)}`,
      `- Kind: ${command.kind}`,
      `- Does: ${command.does}`,
      `- Scope: ${command.scope}`,
      ...(command.refusesKeys ? ["- API keys: refused"] : []),
      ...toolLine(command.tool),
      `- Arguments: ${codeSpan(jsonSchemaType(command.args))}`,
      ...command.secrets.map(
        (secret) =>
          `- Secret: ${codeSpan(secret.field)} from ${codeSpan(secret.variable)}${secret.stdin ? " or stdin" : ""}${secret.json ? ", as JSON" : ""}, never a flag`,
      ),
      ...command.files.map(
        ({ field, flag }) =>
          `- File: ${codeSpan(`--${flag} <path>`)} sends the file as ${codeSpan(field)}`,
      ),
      `- Result: ${codeSpan(jsonSchemaType(command.result))}`,
    ].join("\n"),
  ].join("\n\n");

/** The media service's commands, which `@lar-media/contracts` declares rather than this list. */
const mediaReference = (media: ReadonlyArray<CheckedMediaCommand>): Emitted => ({
  path: "media.md",
  text: [
    `<!-- ${GENERATED_MARK} from packages/contracts/src/media-commands.ts. Do not edit: change the media commands there and run \`pnpm --filter @lar-media/commands generate\`. -->`,
    "# Media service commands",
    "The media service runs these itself, beside the core. Each takes its arguments as flags or `--json`, like any command.",
    ...media.map(mediaEntry),
  ]
    .join("\n\n")
    .concat("\n"),
});

/**
 * The agent skill's reference: one file per domain and one for the media service's commands,
 * loaded on demand (ADR 0021).
 */
export const skillTarget = (root: string): Target => ({
  root,
  emit: (commands, media) => [
    ...[...Map.groupBy(commands, (command) => command.domain)].map(([domain, inDomain]) =>
      reference(domain, inDomain),
    ),
    ...(media.length === 0 ? [] : [mediaReference(media)]),
  ],
});
