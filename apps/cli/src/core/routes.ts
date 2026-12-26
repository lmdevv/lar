import { availableMediaCommands } from "@lar-media/tools/commands";
import { Data, Option } from "effect";

import { generatedCommands } from "../generated/commands";
import { authCommands } from "./auth-commands";
import type { CatalogEntry, CoreGroup, CoreShortcut, ListedCommand, ListedGroup } from "./command";
import { coreGroups } from "../generated/groups";
import { catalogEntry, mediaCommand, pad, shortcutSynopsis } from "./command";
import { hostCommands } from "./host";
import { photosCommands } from "./photos-commands";
import { moviesCommands } from "./stream";

const mediaListed: ReadonlyArray<ListedCommand> = availableMediaCommands.map(mediaCommand);

/**
 * `lar commands` lists the generated core commands and the media commands this build supports.
 * `lar call` runs them by name.
 */
const listedCommands: ReadonlyArray<ListedCommand> = [...generatedCommands, ...mediaListed];

/** A command in a core group: generated from the command list, or written by hand. */
export type CoreEntry = Data.TaggedEnum<{
  Generated: { readonly command: ListedCommand };
  HandWritten: { readonly command: CoreShortcut };
}>;

/** Constructors and matchers for `CoreEntry`. */
export const CoreEntry = Data.taggedEnum<CoreEntry>();

/** Every command in the core groups, hand-written first. */
export const coreEntries: ReadonlyArray<CoreEntry> = [
  ...[...authCommands, ...hostCommands, ...moviesCommands, ...photosCommands].map((command) =>
    CoreEntry.HandWritten({ command }),
  ),
  ...generatedCommands.map((command) => CoreEntry.Generated({ command })),
];

const pathOf = (entry: CoreEntry): string => entry.command.path;

const groupOf = (entry: CoreEntry): ListedGroup => entry.command.group;

const table: ReadonlyMap<string, CoreEntry> = new Map(
  coreEntries.map((entry) => [pathOf(entry), entry] as const),
);

/** Whether `word` names a core group, such as `admin`. */
export const isCoreGroup = (word: string): word is CoreGroup =>
  coreGroups.some((group) => group === word);

const LONGEST_PATH = Math.max(...coreEntries.map((entry) => pathOf(entry).split(" ").length));

/**
 * The core command the leading words name, trying the longest path first, and how many words it
 * took. `words` are already kebab case and lower case.
 */
export const resolveCore = (
  words: ReadonlyArray<string>,
): Option.Option<{ readonly entry: CoreEntry; readonly taken: number }> => {
  const leading = words.slice(0, LONGEST_PATH);

  return Option.firstSomeOf(
    leading.map((_, index) => {
      const taken = leading.length - index;

      return Option.map(
        Option.fromNullishOr(table.get(leading.slice(0, taken).join(" "))),
        (entry) => ({ entry, taken }),
      );
    }),
  );
};

/** The listed command named `name`, for `lar call`. */
export const listedCommandNamed = (name: string): Option.Option<ListedCommand> =>
  Option.fromNullishOr(listedCommands.find((command) => command.name === name));

const SUMMARIES = {
  auth: "Sign in, and manage your sessions, API keys, device sign-ins, and account",
  admin:
    "Manage the core's users, invites, reset links, groups, and restrictions; reset a password on the server host",
  movies: "Movies and shows",
  music: "Music",
  photos:
    "Photos: your private vault, which `lar photos upload` fills, and the photo libraries shared with you",
} as const satisfies { readonly [Group in CoreGroup]: string };

const EMPTY = {
  auth: "None yet",
  admin: "None yet",
  movies: "None yet",
  music: "None yet",
  photos: "None yet",
} as const satisfies { readonly [Group in CoreGroup]: string };

const inGroup = (group: CoreGroup): ReadonlyArray<CoreEntry> =>
  coreEntries.filter((entry) => groupOf(entry) === group);

const groupSummary = (group: CoreGroup): string =>
  inGroup(group).length === 0 ? `${SUMMARIES[group]}. ${EMPTY[group]}` : SUMMARIES[group];

/** The Groups section of `lar --help`. */
export const groupsHelp = (): ReadonlyArray<string> => [
  "Groups (lar <group> --help lists a group)",
  ...pad(coreGroups.map((group) => [group, groupSummary(group)] as const)),
];

const helpRow = (entry: CoreEntry): readonly [string, string] =>
  CoreEntry.$match(entry, {
    HandWritten: ({ command }) => [`lar ${shortcutSynopsis(command)}`, command.summary] as const,
    Generated: ({ command }) => [`lar ${command.path}`, command.summary] as const,
  });

/**
 * `lar admin --help`, or `lar admin users --help` for the commands under those words. Empty
 * when no command starts with them.
 */
export const prefixHelp = (words: ReadonlyArray<string>): Option.Option<string> => {
  const [group] = words;
  const prefix = words.join(" ");

  const entries = coreEntries.filter((entry) => `${pathOf(entry)} `.startsWith(`${prefix} `));

  if (group !== undefined && isCoreGroup(group) && entries.length === 0 && words.length === 1) {
    return Option.some(`lar ${group}. ${groupSummary(group)}.`);
  }

  return entries.length === 0
    ? Option.none()
    : Option.some(
        [
          `Usage: lar ${prefix} <command> [flags]`,
          "",
          ...pad(entries.map(helpRow)),
          "",
          `Run lar ${prefix} <command> --help for its flags.`,
        ].join("\n"),
      );
};

/**
 * `lar commands`: the core groups' commands, hand-written first, then the media service's. A
 * hand-written command lists the scope as `varies`; none refuses a session signed in with an API
 * key, and none is an agent tool.
 */
export const catalog = (): ReadonlyArray<CatalogEntry> => [
  ...coreEntries.map((entry) =>
    CoreEntry.$match(entry, {
      Generated: ({ command }) => catalogEntry(command),
      HandWritten: ({ command }): CatalogEntry => ({
        name: command.path,
        command: `lar ${command.path}`,
        synopsis: `lar ${shortcutSynopsis(command)}`,
        group: command.group,
        kind: "shortcut",
        does: command.does,
        scope: "varies",
        refusesKeys: false,
        tool: "never",
        summary: command.summary,
        positional: null,
        flags: Object.entries(command.options).map(([flag, option]) => ({
          flag: `--${flag}`,
          field: flag,
          type: option.type === "boolean" ? "boolean" : "text",
          required: false,
        })),
        args: { type: "object" },
        secrets: [],
      }),
    }),
  ),
  ...mediaListed.map(catalogEntry),
];
