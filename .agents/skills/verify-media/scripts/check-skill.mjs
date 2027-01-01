// Checks the skill's own files against each other and against the code they describe:
//
//   check-skill.mjs [SKILL_DIR]
//
// - Each feature file holds the four H2 sections of the feature entry contract, in order, and opens
//   its driving section with `Preconditions:`. Its folder's README lists it.
// - No feature file reaches around the app, into the side's container or the core's admin functions.
// - Each `lar` command a feature file cites is in the command list the CLI is generated from, or
//   among the commands the CLI's own source defines, and takes the flags the file gives it.
// - Each `$S` command any file cites is one the helper's usage lists.
// - Each relative link leads to a file, and to a heading in it.
//
// Prints one line per problem and exits 1 when there is any.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scripts = dirname(fileURLToPath(import.meta.url));
const repo = resolve(scripts, "../../../..");

export const SECTIONS = ["Sub-features", "How to get to it (user POV)", "Driving it with verify-media", "Gotchas"];

/** What only a hand inside the container or the core's admin functions can do. */
export const BANNED = {
  patchDocumentsFields: "writes the core's tables by hand",
  CONVEX_SELF_HOSTED_ADMIN_KEY: "reads the core's admin key",
  "argv-secret": "reads the core's instance secret",
  "s6-svc": "controls the services in the side's container",
};

// ---------------------------------------------------------------------------------- reading Markdown

/** A file's lines with every fenced code block emptied, so a `#` in a script is no heading. */
const prose = (text) => {
  let fence = null;
  return text.split("\n").map((line) => {
    const mark = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence === null && mark) fence = mark;
    else if (fence !== null) {
      if (mark?.startsWith(fence)) fence = null;
    } else return line;
    return "";
  });
};

const lineAt = (text, index) => text.slice(0, index).split("\n").length;

/** The headings of a file as GitHub's anchors name them, a repeated one numbered from 1. */
export const anchorsOf = (text) => {
  const seen = new Map();
  const anchors = new Set();
  for (const line of prose(text)) {
    const title = /^#{1,6}\s+(.*?)\s*#*$/u.exec(line)?.[1];
    if (title === undefined) continue;
    const plain = title.replaceAll(/\[([^\]]*)\]\([^)]*\)/gu, "$1").replaceAll("`", "");
    const slug = plain.toLowerCase().replaceAll(/[^\p{L}\p{N}\s_-]/gu, "").replaceAll(/\s/gu, "-");
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    anchors.add(count === 0 ? slug : `${slug}-${count}`);
  }
  return anchors;
};

/** Every code span and logical line of fenced code (joining trailing `\` continuations), with the line it starts on. */
export const codeOf = (text) => {
  const found = [];
  let fence = null;
  let pending = null;
  const flush = () => {
    if (pending !== null) {
      found.push(pending);
      pending = null;
    }
  };
  const inline = text.split("\n").map((line, index) => {
    const mark = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence === null && mark) {
      fence = mark;
      return "";
    }
    if (fence === null) return line;
    if (mark?.startsWith(fence)) {
      flush();
      fence = null;
    } else {
      const trimmed = line.trim();
      const continued = /\\$/u.test(trimmed);
      const part = continued ? trimmed.slice(0, -1).trimEnd() : trimmed;
      if (pending === null) pending = { line: index + 1, code: part };
      else pending.code = `${pending.code} ${part}`.trim();
      if (!continued) flush();
    }
    return "";
  });
  flush();
  const rest = inline.join("\n");
  // A span ends at the first run of as many backticks as opened it, in the same paragraph.
  for (const match of rest.matchAll(/(?<!`)(`+)(?!`)((?:(?!\n\s*\n)[\s\S])*?)(?<!`)\1(?!`)/gu)) {
    found.push({ line: lineAt(rest, match.index), code: match[2].replaceAll(/\s+/gu, " ").trim() });
  }
  return found;
};

// ------------------------------------------------------------------------------------- the checks

export const checkSections = (text) => {
  const lines = prose(text);
  const titles = lines.flatMap((line, index) => (line.startsWith("## ") ? [{ title: line.slice(3).trim(), line: index + 1 }] : []));
  const problems = [];
  if (titles.map(({ title }) => title).join("\n") !== SECTIONS.join("\n")) {
    problems.push({ line: titles[0]?.line ?? 1, message: `its H2 sections are ${titles.map(({ title }) => `"${title}"`).join(", ") || "missing"}; a feature file has exactly ${SECTIONS.map((title) => `"${title}"`).join(", ")}` });
  }
  const driving = titles.find(({ title }) => title === SECTIONS[2]);
  if (driving) {
    const first = lines.slice(driving.line).find((line) => line.trim() !== "");
    if (!first?.startsWith("Preconditions:")) problems.push({ line: driving.line, message: `"${SECTIONS[2]}" does not start with "Preconditions:"` });
  }
  return problems;
};

export const checkBanned = (text) =>
  text.split("\n").flatMap((line, index) =>
    Object.entries(BANNED).flatMap(([word, why]) => (line.includes(word) ? [{ line: index + 1, message: `${word} ${why}; prove a feature the way its user reaches it, and keep a fault in references/fault-injection.md` }] : [])),
  );

const LEADING_VALUE_FLAGS = new Set(["--format", "--profile", "--limit", "--cursor", "--server"]);

/** Finds the matching `)` for a `$(` starting at `open` (index of `(`), respecting nested parens and quotes. */
const findSubshellEnd = (code, open) => {
  let depth = 1;
  let quote = null;
  for (let i = open + 1; i < code.length; i += 1) {
    const ch = code[i];
    if (quote !== null) {
      if (ch === "\\" && quote === '"') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
};

/** Splits a shell line/span into command segments at unquoted separators and double-quoted `$(...)`. */
const shellSegments = (code) => {
  const segments = [];
  let start = 0;
  let quote = null;
  const push = (end) => {
    const part = code.slice(start, end).trim();
    if (part !== "") segments.push(part);
  };
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    if (quote !== null) {
      if (ch === "\\" && quote === '"') {
        i += 1;
      } else if (quote === '"' && ch === "$" && code[i + 1] === "(") {
        const close = findSubshellEnd(code, i + 1);
        if (close > i + 1) {
          segments.push(...shellSegments(code.slice(i + 2, close)));
          i = close;
        }
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "$" && code[i + 1] === "(") {
      push(i);
      start = i + 2;
      i += 1;
      continue;
    }
    if ((ch === "&" && code[i + 1] === "&") || (ch === "|" && code[i + 1] === "|")) {
      push(i);
      start = i + 2;
      i += 1;
      continue;
    }
    if (ch === ";" || ch === "(" || ch === ")" || ch === "`") {
      push(i);
      start = i + 1;
      continue;
    }
    // Keep word-internal alternations like `status|configure`, split actual pipes.
    if (ch === "|" && !(/\w/u.test(code[i - 1] ?? "") && /\w/u.test(code[i + 1] ?? ""))) {
      push(i);
      start = i + 1;
    }
  }
  push(code.length);
  return segments;
};

/** The words of a command up to the first quote, placeholder, flag, or redirection, and the flags of all of it. */
const wordsOf = (rest) => {
  // What stands in quotes is a value, never a flag or an operator.
  const tokens = rest.replaceAll(/'[^']*'|"[^"]*"/gu, "''").split(/\s+/u).filter(Boolean);
  const end = tokens.findIndex((token) => /^[|>&;)]|^2>/u.test(token));
  const own = end < 0 ? tokens : tokens.slice(0, end);
  const flags = [];
  let index = 0;
  // Global flags such as `--profile x` may precede the subcommand words.
  while (index < own.length && /^--[a-z][a-z-]*/u.test(own[index])) {
    const flag = /^(--[a-z][a-z-]*)/u.exec(own[index])[1];
    flags.push(flag);
    const hasInlineValue = own[index].includes("=");
    index += 1;
    if (!hasInlineValue && LEADING_VALUE_FLAGS.has(flag) && index < own.length && !own[index].startsWith("-")) index += 1;
  }
  const restTokens = own.slice(index);
  const stop = restTokens.findIndex((token) => !/^[A-Za-z][\w.|-]*$/u.test(token));
  const words = stop < 0 ? restTokens : restTokens.slice(0, stop);
  for (const token of restTokens) {
    const flag = /^\[?(--[a-z][a-z-]*)/u.exec(token)?.[1];
    if (flag !== undefined) flags.push(flag);
  }
  return { words, flags };
};

const ENV_ASSIGN = /^[A-Za-z_]\w*=(?:'[^']*'|"[^"]*"|\S*)(?:\s+|$)/u;
const KEYWORD = /^(?:(?:if|then|elif|else|do|while|until)\b|!)\s*/u;
const TIMEOUT_WRAP = /^timeout(?:\s+(?:--[\w-]+(?:=\S+)?|-[ks]\s+\S+|-[a-z]))*\s+\d+(?:\.\d+)?[smhd]?\s+/u;
const ENV_WRAP = /^env(?:\s+(?:-[uC]\s+\S+|--(?:unset|chdir)(?:=\S+|\s+\S+)|-[i0]|--ignore-environment|[A-Za-z_]\w*=(?:'[^']*'|"[^"]*"|\S*)))*\s+/u;
const LAR_INVOCATION = /^(?:lar|\$S\s+cli(?:\s+--(?:side|as)\s+(?:<[^>]+>|\S+))*(?:\s+--)?)(?=\s|$)([\s\S]*)$/u;

/** The `lar` commands a piece of code runs, after `lar` or after `$S cli` and its own options. */
export const larCommandsIn = (code) => {
  const found = [];
  for (let segment of shellSegments(code)) {
    let changed = true;
    while (changed) {
      changed = false;
      for (const prefix of [KEYWORD, ENV_ASSIGN, ENV_WRAP, TIMEOUT_WRAP]) {
        const match = prefix.exec(segment);
        if (match) {
          segment = segment.slice(match[0].length);
          changed = true;
        }
      }
    }
    const match = LAR_INVOCATION.exec(segment);
    if (match) found.push(wordsOf(match[1]));
  }
  return found;
};

/** `cli` is `{ paths: Map<"movies titles list", Set<flag> | null>, calls: Set<name> }`; null takes any flag. */
export const checkCommand = ({ words, flags }, cli) => {
  if (words.length === 0) return null;
  const text = `lar ${words.join(" ")}`;
  if (words[0] === "call") return words[1] === undefined || cli.calls.has(words[1]) ? null : `\`${text}\`: no command is named ${words[1]}`;
  // `my-list list|add` names one command for each word.
  const spelled = words.reduce((all, word) => all.flatMap((path) => word.split("|").map((each) => [...path, each])), [[]]);
  for (const path of spelled) {
    // The command's own words, after which come positional values.
    let length = path.length;
    while (length > 0 && !cli.paths.has(path.slice(0, length).join(" "))) length -= 1;
    if (length === 0) {
      const group = path.join(" ");
      if (flags.length === 0 && [...cli.paths.keys()].some((known) => known.startsWith(`${group} `))) continue;
      return `\`${text}\`: the CLI has no \`lar ${group}\``;
    }
    const known = cli.paths.get(path.slice(0, length).join(" "));
    if (spelled.length > 1 || known === null) continue;
    const wrong = flags.find((flag) => !known.has(flag) && !known.has(flag.replace(/^--no-/u, "--")));
    if (wrong) return `\`${text}\` takes no ${wrong}`;
  }
  return null;
};

export const checkHelper = (code, usage) =>
  [...code.matchAll(/\$S ([a-z][\w-]*)/gu)].flatMap((match) => (usage.has(match[1]) ? [] : [`\`$S ${match[1]}\`: the helper has no such command`]));

export const checkLinks = (file, text) => {
  // A link inside code is an example, not a link.
  const plain = prose(text).join("\n").replaceAll(/(?<!`)(`+)(?!`)((?:(?!\n\s*\n)[\s\S])*?)(?<!`)\1(?!`)/gu, (span) => span.replaceAll(/[^\n]/gu, " "));
  return [...plain.matchAll(/\]\(([^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\)/gu)].flatMap((match) => {
    const [target, anchor] = match[1].split("#");
    if (/^[a-z][a-z+.-]*:/iu.test(match[1])) return [];
    const path = target === "" ? file : resolve(dirname(file), target);
    const line = lineAt(plain, match.index);
    if (!existsSync(path)) return [{ line, message: `${match[1]} leads to no file` }];
    if (anchor === undefined || !path.endsWith(".md")) return [];
    return anchorsOf(readFileSync(path, "utf8")).has(anchor) ? [] : [{ line, message: `${match[1]}: ${relative(repo, path)} has no heading #${anchor}` }];
  });
};

// ----------------------------------------------------------------------------- what the code offers

const GLOBAL_FLAGS = ["--format", "--human", "--profile", "--verbose", "--help", "--version", "--json", "--limit", "--cursor"];

const kebab = (name) => name.replaceAll(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`);

/** The commands the CLI defines itself, read from its source: `coreShortcut("auth", "login", …)` and `path: "logs"`. */
export const shortcutsIn = (source) => [
  ...[...source.matchAll(/\bcoreShortcut\(\s*"([\w-]+)",\s*"([\w-]+)"/gu)].map((match) => `${match[1]} ${match[2]}`),
  ...[...source.matchAll(/:\s*ShortcutCommand\s*=\s*\{\s*path:\s*"([^"]+)"/gu)].map((match) => match[1]),
];

export const readCli = async () => {
  // The contracts import their own modules without extensions, which Node alone does not resolve.
  registerHooks({
    resolve: (specifier, context, next) => {
      try {
        return next(specifier, context);
      } catch (error) {
        if (specifier.startsWith(".") && !/\.[cm]?[jt]s$/u.test(specifier)) return next(`${specifier}.ts`, context);
        throw error;
      }
    },
  });
  const from = (path) => import(join(repo, path));
  const [{ commands }, { cliPath }, { listedMediaCommands }] = await Promise.all([
    from("packages/commands/src/index.ts"),
    from("packages/commands/src/cli.ts"),
    from("packages/contracts/src/media-commands.ts"),
  ]);
  const paths = new Map();
  for (const command of commands) {
    const [domain] = command.name.split(".");
    const fields = Object.keys(command.args ?? {}).map((name) => `--${kebab(name)}`);
    paths.set(cliPath({ ...command, domain }).join(" "), new Set([...fields, ...GLOBAL_FLAGS]));
  }
  const own = join(repo, "apps/cli/src");
  for (const name of readdirSync(own, { recursive: true })) {
    if (!name.endsWith(".ts") || name.endsWith(".test.ts") || name.startsWith("generated")) continue;
    for (const path of shortcutsIn(readFileSync(join(own, name), "utf8"))) paths.set(path, null);
  }
  for (const path of ["commands", "mcp"]) paths.set(path, null);
  return { paths, calls: new Set([...commands, ...listedMediaCommands].map(({ name }) => name)) };
};

/** The commands in the usage at the top of verify-media.sh. */
export const readUsage = () =>
  new Set([...readFileSync(join(scripts, "verify-media.sh"), "utf8").matchAll(/^# {3}verify-media\.sh ([a-z][\w-]*)/gmu)].map((match) => match[1]));

const markdownIn = (folder) => (existsSync(folder) ? readdirSync(folder, { recursive: true }).filter((name) => name.endsWith(".md")).map((name) => join(folder, name)).sort() : []);

/** Every problem in the skill at `root`, as `path:line: message`. */
export const checkSkill = (root, cli, usage) => {
  const features = markdownIn(join(root, "features"));
  const files = [join(root, "SKILL.md"), ...features, ...markdownIn(join(root, "references"))];
  return files.flatMap((file) => {
    if (!existsSync(file) || !statSync(file).isFile()) return [`${file}:1: is missing`];
    const text = readFileSync(file, "utf8");
    const problems = checkLinks(file, text);
    for (const { line, code } of codeOf(text)) {
      problems.push(...checkHelper(code, usage).map((message) => ({ line, message })));
      problems.push(...larCommandsIn(code).flatMap((command) => checkCommand(command, cli) ?? []).map((message) => ({ line, message })));
    }
    if (features.includes(file)) {
      problems.push(...checkBanned(text));
      if (basename(file) !== "README.md") {
        problems.push(...checkSections(text));
        const index = join(dirname(file), "README.md");
        if (!existsSync(index) || !readFileSync(index, "utf8").includes(`](./${basename(file)})`)) problems.push({ line: 1, message: "its folder's README.md does not list it" });
      }
    }
    return problems.sort((a, b) => a.line - b.line).map(({ line, message }) => `${relative(process.cwd(), file)}:${line}: ${message}`);
  });
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const problems = checkSkill(resolve(process.argv[2] ?? join(scripts, "..")), await readCli(), readUsage());
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exit(1);
  console.log("the skill's sections, links, and commands check out");
}
