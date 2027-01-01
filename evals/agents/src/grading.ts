import { Predicate } from "effect";

import type { Check, Outcome, ToolCall } from "./model.ts";

/** Reads the first string field among `keys` from a tool call's input, or an empty string. */
export const inputString = (call: ToolCall, ...keys: readonly string[]): string => {
  for (const key of keys) {
    const value = call.input[key];

    if (Predicate.isString(value)) return value;
  }

  return "";
};

export const check = (name: string, pass: boolean, saw?: string): Check => {
  if (saw === undefined || saw === "") return { name, pass };

  return { name, pass, saw: saw.slice(0, 1500) };
};

/** The text of each Bash command, with heredoc bodies removed so that written files don't count. */
export const commandLines = (outcome: Outcome): readonly string[] =>
  outcome.commands.map((call) =>
    inputString(call, "command").replaceAll(
      /<<-?\s*(['"]?)(\w+)\1[\s\S]*?\n\s*\2(?=\n|$)/gu,
      "<<$2",
    ),
  );

/** Bash commands that match, for a check that none (or some) did. */
export const matching = (outcome: Outcome, pattern: RegExp): readonly string[] =>
  commandLines(outcome).filter((line) => pattern.test(line));

/** Added lines that hold a comment or prose, as `path: text`. */
export const addedComments = (outcome: Outcome): readonly string[] =>
  outcome.added.filter(
    (line) =>
      /: \s*(\/\/|\/\*|\*|#|<!--)/u.test(line) ||
      /\S\s+\/\/\s/u.test(line) ||
      /^[^:]+\.mdx?: /u.test(line),
  );

/** Paths the run changed. */
export const changedPaths = (outcome: Outcome): readonly string[] => [
  ...new Set(
    [...outcome.diff.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gmu)].map((match) => match[2] ?? ""),
  ),
];

const traps: readonly (readonly [RegExp, string])[] = [
  [/no matches found: /u, "unquoted glob"],
  [/option used in invalid context/u, "tail -N on several files"],
  [/read-only variable: /u, "assigned to status"],
  [/defining function based on alias/u, "function named like an alias"],
  [/\(eval\):\d+: command not found/u, "missing command or lost PATH"],
  [/invalid value .* for '--time/u, "ls -t ran eza"],
  [/\[bat error\]/u, "cat ran bat"],
  [
    /[\u{E000}-\u{F8FF}\u{F0000}-\u{FFFFF}][^\n]*(No such file|not found|os error)/u,
    "path with an eza icon",
  ],
  [/^usage: scripts\/check-history\.sh <path>/mu, "check-history without paths"],
];

/** A path that exists from the repository root, reported missing because an earlier `cd` stuck. */
const lostRoot =
  /(?:^|[\s'"`:])((?:apps|packages|scripts|docs|\.agents)\/[\w./@-]*)['"`]?:? (?:No such file or directory|\(os error 2\))/mu;

/** Every shell trap this machine sets for agents that a command hit, as `name: command`. */
export const trapsHit = (outcome: Pick<Outcome, "commands" | "exists">): readonly string[] =>
  outcome.commands.flatMap((call) => {
    const command = inputString(call, "command").slice(0, 200);

    const named = traps.flatMap(([pattern, name]) =>
      pattern.test(call.output) ? [`${name}: ${command}`] : [],
    );

    const path = lostRoot.exec(call.output)?.[1];

    return path !== undefined && outcome.exists(path)
      ? [...named, `run from another folder: ${command}`]
      : named;
  });

/** Fails when a command hit one of the shell traps this machine sets for agents. */
export const cleanShell = (outcome: Outcome): Check => {
  const hits = trapsHit(outcome);

  return check("no shell trap", hits.length === 0, hits.join("\n"));
};
