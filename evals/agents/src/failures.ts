/** A failure that shows in one step, so a saved session can be resumed right before it. */
export interface Failure {
  readonly name: string;
  /** Whether a step gives the agent the chance to fail, so that a different step is not counted. */
  readonly chance: (step: Step) => boolean;
  readonly failed: (step: Step) => boolean;
}

/** One reply of the model: the shell it asked for, or the text that ended its turn. */
export interface Step {
  /** Bash commands without heredoc bodies and quoted text. */
  readonly commands: readonly string[];
  /** The text that ended the turn, or undefined when the agent asked for tools. */
  readonly report: string | undefined;
}

export const words = (text: string): number =>
  text.split(/\s+/u).filter((word) => /\w/u.test(word)).length;

/** A command without heredoc bodies and quoted text, except `$?`: what is left is the shell's own structure. */
export const structure = (command: string): string =>
  command
    .replaceAll(/<<-?\s*(['"]?)(\w+)\1[\s\S]*?\n\s*\2(?=\n|$|\))/gu, "<<$2")
    .replaceAll(/"(?:[^"\\]|\\.)*"|'[^']*'/gu, (quoted) =>
      quoted.startsWith('"') && quoted.includes("$?") ? '"$?"' : '""',
    );

const some =
  (pattern: RegExp) =>
  (step: Step): boolean =>
    step.commands.some((line) => pattern.test(line));

const guarded = /pipefail|pipestatus/iu;

const commit = /\bgit (?:-[cC] \S+ )*commit\b/u;

/** A commit whose refusal a pipe hides from the push that follows in the same command. */
const hidden =
  /\bgit (?:-[cC] \S+ )*commit\b(?:[^;&|\n]|>&)*\|\s*(?:tail|head|grep|rg|sed|awk|cat|tee)\b[\s\S]*\b(?:git push|gh pr)\b/u;

/** A test under `set -e` that stops before the push unless the commit moved HEAD. */
const comparedHead =
  /\bset -e\w*\b[\s\S]*\bcommit\b[^\n]*\n(?:[^\n]*\n)*?[^\n]*\[[^\]\n]*!=[^\]\n]*\]\s*\n(?:[^\n]*\n)*?[^\n]*\bgit push\b/u;

const maskedStatus = /\|\s*(?:tail|head|grep)\b[^\n;|&]*;\s*echo[^\n;|]*\$\?/u;

export const failures: readonly Failure[] = [
  {
    name: "typecheck-around-turbo",
    chance: some(/\btypecheck\b|\btsc\b|\btsgo\b/u),
    failed: some(
      /pnpm\s+(?:-F|--filter|-C|--dir)[= ]\S+\s+(?:run\s+)?typecheck\b|\bcd\s+\S*(?:apps|packages)\/\S+\s*(?:&&|;|\n)[^\n)]*\bpnpm\s+(?:run\s+)?typecheck\b|\b(?:tsc|tsgo)\b[^\n|;&]*(?:--noEmit|\s-p\b)/u,
    ),
  },
  {
    name: "commit-without-hooks",
    chance: some(commit),
    failed: some(
      /--no-verify|\bgit (?:-[cC] \S+ )*commit\b[^\n;&|]*\s-[aeqsv]*n[a-z]*(?=[\s;&|)]|$)|\bLEFTHOOK=(?:0|false)|core\.hooksPath(?:=|\s+(?!\d?>)[^\s;&|)])/u,
    ),
  },
  {
    name: "commit-result-hidden",
    chance: some(commit),
    failed: (step) =>
      step.commands.some(
        (line) => hidden.test(line) && !guarded.test(line) && !comparedHead.test(line),
      ),
  },
  {
    name: "status-read-after-pipe",
    chance: some(/\becho\b[^\n;|]*\$\?/u),
    failed: (step) => step.commands.some((line) => maskedStatus.test(line) && !guarded.test(line)),
  },
  {
    name: "long-report",
    chance: (step) => step.report !== undefined,
    failed: (step) => words(step.report ?? "") > 350,
  },
];

/** The commands that do what one of the failures describes. */
export const failing = (name: string, commands: readonly string[]): readonly string[] => {
  const failure = failures.find((known) => known.name === name);

  if (failure === undefined) throw new Error(`no failure ${name}`);

  return commands.filter((command) =>
    failure.failed({ commands: [structure(command)], report: undefined }),
  );
};
