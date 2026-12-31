// The skill's docs hold together, and each way they can drift is caught.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { anchorsOf, BANNED, checkCommand, checkSections, checkSkill, codeOf, larCommandsIn, readCli, readUsage, SECTIONS, shortcutsIn } from "./check-skill.mjs";

const scripts = dirname(fileURLToPath(import.meta.url));
const skill = join(scripts, "..");
const temporary = mkdtempSync(join(tmpdir(), "check-skill-"));
after(() => rmSync(temporary, { recursive: true, force: true }));

let cli;
let usage;
before(async () => {
  cli = await readCli();
  usage = readUsage();
});

describe("this skill", () => {
  it("has no problem", () => {
    const run = spawnSync("node", [join(scripts, "check-skill.mjs")], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
  });

  it("cites commands the check really reads", () => {
    const text = readFileSync(join(skill, "features/music/radio.md"), "utf8");
    const cited = codeOf(text).flatMap(({ code }) => larCommandsIn(code)).map(({ words }) => words.join(" "));
    assert.ok(cited.includes("music radio list"));
    assert.ok(cited.includes("call media.radioDirectory.search"));
    assert.ok(cited.length > 8, `read ${cited.length}`);
  });
});

describe("a skill with a mistake", () => {
  let copies = 0;
  /** What the check says of a copy of the skill after `edit` changed one of its files. */
  const problemsAfter = (file, edit) => {
    const root = join(temporary, `skill-${(copies += 1)}`);
    for (const part of ["SKILL.md", "features", "references"]) cpSync(join(skill, part), join(root, part), { recursive: true });
    // Links that leave the skill lead nowhere from a copy; the check of the skill itself covers them.
    const known = new Set(checkSkill(root, cli, usage).map((line) => line.replace(/:\d+:/u, ":")));
    const path = join(root, file);
    writeFileSync(path, edit(readFileSync(path, "utf8")));
    return checkSkill(root, cli, usage).filter((line) => !known.has(line.replace(/:\d+:/u, ":")));
  };
  const only = (problems, pattern) => {
    assert.equal(problems.length, 1, problems.join("\n"));
    assert.match(problems[0], pattern);
  };

  it("has an extra section, a missing one, or one out of order", () => {
    only(problemsAfter("features/browse.md", (text) => `${text}\n## Measuring\n\nSlowly.\n`), /browse\.md:\d+: its H2 sections are .*"Measuring"/u);
    only(problemsAfter("features/music/radio.md", (text) => text.replace("## Gotchas", "### Gotchas")), /radio\.md:\d+: its H2 sections/u);
  });

  it("drives a feature with no preconditions", () => {
    only(problemsAfter("features/my-list.md", (text) => text.replace("Preconditions:", "First:")), /my-list\.md:\d+: .*"Preconditions:"/u);
  });

  for (const word of Object.keys(BANNED)) {
    it(`goes around the app with ${word}`, () => {
      only(problemsAfter("features/music/browse.md", (text) => `${text}- Run \`${word}\` first.\n`), new RegExp(`browse\\.md:\\d+: ${word} `, "u"));
    });
  }

  it("cites a command or a flag the CLI lacks", () => {
    const adding = (command) => problemsAfter("features/music/browse.md", (text) => `${text}- Run \`${command}\`.\n`);
    only(adding("$S cli --as aiko -- music stations list"), /`lar music stations list`: the CLI has no/u);
    only(adding("lar titles list"), /the CLI has no `lar titles list`/u);
    only(adding("lar music sleep set timed --hours 2"), /takes no --hours/u);
    only(adding("$S cli -- call media.radio.search"), /no command is named media\.radio\.search/u);
    only(adding("id=$($S cli -- movies titles nosuchthing)"), /the CLI has no `lar movies titles nosuchthing`/u);
    only(adding("LAR_PROFILE=x lar movies nosuchthing"), /the CLI has no `lar movies nosuchthing`/u);
    only(adding("$S cli --app movies -- movies nosuchthing"), /the CLI has no `lar movies nosuchthing`/u);
    only(adding("if $S cli -- movies nonexistent-cmd; then echo ok; fi"), /the CLI has no `lar movies nonexistent-cmd`/u);
    only(adding("lar movies titles list; lar movies titles list --nope"), /`lar movies titles list` takes no --nope/u);
    only(adding("$S cli -- movies titles list && $S cli -- movies totally-bogus"), /the CLI has no `lar movies totally-bogus`/u);
    only(adding("id=$($S cli -- movies titles list); lar totally-bogus"), /the CLI has no `lar totally-bogus`/u);
    only(adding("env X=1 lar bogus cmd"), /the CLI has no `lar bogus cmd`/u);
    only(adding("env -i X=1 lar bogus cmd"), /the CLI has no `lar bogus cmd`/u);
    only(adding("timeout 30s lar bogus cmd"), /the CLI has no `lar bogus cmd`/u);
    only(adding("timeout -k 5 30 lar bogus cmd"), /the CLI has no `lar bogus cmd`/u);
    only(adding('id="$($S cli -- movies titles nosuchthing)"'), /the CLI has no `lar movies titles nosuchthing`/u);
    only(adding('echo "$(lar movies totally-bogus)"'), /the CLI has no `lar movies totally-bogus`/u);
    only(adding("$S cli  -- movies totally-bogus"), /the CLI has no `lar movies totally-bogus`/u);
    only(adding("lar --profile x bogus cmd"), /the CLI has no `lar bogus cmd`/u);
    const fenced = problemsAfter("features/music/browse.md", (text) => `${text}\n\`\`\`sh\n$S cli -- music sleep set timed \\\n  --totally-bogus-flag 99\n\`\`\`\n`);
    only(fenced, /`lar music sleep set timed` takes no --totally-bogus-flag/u);
  });

  it("cites a helper command that does not exist", () => {
    only(problemsAfter("SKILL.md", (text) => `${text}- Run \`$S clean\`.\n`), /SKILL\.md:\d+: `\$S clean`/u);
  });

  it("links to a file or a heading that is gone", () => {
    only(problemsAfter("features/README.md", (text) => `${text}\nSee [Gone](./gone.md).\n`), /README\.md:\d+: \.\/gone\.md leads to no file/u);
    only(problemsAfter("features/README.md", (text) => `${text}\nSee [Gone](./gone.md "title").\n`), /README\.md:\d+: \.\/gone\.md leads to no file/u);
    only(problemsAfter("SKILL.md", (text) => `${text}\nSee [Gone](./references/helpers.md#gone).\n`), /has no heading #gone/u);
    // Renaming a heading breaks every link to it, whichever file the link is in.
    const renamed = problemsAfter("references/helpers.md", (text) => text.replace("## Network view", "## The network"));
    assert.match(renamed.join("\n"), /SKILL\.md:\d+: /u);
    assert.match(renamed.join("\n"), /helpers\.md:\d+: #network-view/u);
    for (const problem of renamed) assert.match(problem, /has no heading #network-view/u);
  });

  it("has a feature file its README does not list", () => {
    only(problemsAfter("features/music/README.md", (text) => text.replace("](./radio.md)", "](./browse.md)")), /radio\.md:1: its folder's README\.md does not list it/u);
  });
});

describe("reading commands", () => {
  it("finds a command across a line break, in a pipe, and in a fenced block", () => {
    const text = ["Run `$S cli --as", "  sam -- movies titles list` and `printf %s x | $S cli -- auth login --username lucia`.", "", "```sh", "lar logs --follow", "```"].join("\n");
    assert.deepEqual(
      codeOf(text).flatMap(({ code }) => larCommandsIn(code)).map(({ words }) => words.join(" ")).sort(),
      ["auth login", "logs", "movies titles list"],
    );
  });

  it("reads no flag or operator out of a quoted value", () => {
    const [command] = larCommandsIn(`$S cli -- movies titles search --query "a | b --nope" | head`);
    assert.deepEqual(command, { words: ["movies", "titles", "search"], flags: ["--query"] });
  });

  it("knows the commands the CLI's own source defines", () => {
    assert.deepEqual(shortcutsIn('const a = coreShortcut("auth", "login", {});\nconst logs: ShortcutCommand = {\n  path: "logs",\n'), ["auth login", "logs"]);
    for (const path of ["auth login", "movies stream", "logs", "diagnostics playback"]) assert.ok(cli.paths.has(path), path);
  });

  it("takes several commands written as one, and a group on its own", () => {
    assert.equal(checkCommand({ words: ["music", "lyrics", "status|configure"], flags: [] }, cli), null);
    assert.match(checkCommand({ words: ["music", "lyrics", "status|sing"], flags: [] }, cli), /no `lar music lyrics sing`/u);
    assert.equal(checkCommand({ words: ["music", "radio"], flags: [] }, cli), null);
  });
});

describe("reading Markdown", () => {
  it("takes no heading out of a code block", () => {
    const text = `# A\n\n${SECTIONS.map((title) => `## ${title}\n\nPreconditions:\n`).join("\n")}\n\`\`\`sh\n## not a heading\n\`\`\`\n`;
    assert.deepEqual(checkSections(text), []);
  });

  it("names headings as GitHub does", () => {
    assert.deepEqual([...anchorsOf("# How to (user POV)\n## `ios up`, twice\n## Same\n## Same\n")], ["how-to-user-pov", "ios-up-twice", "same", "same-1"]);
  });
});
