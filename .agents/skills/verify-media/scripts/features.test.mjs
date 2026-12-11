// The feature map's shape: each feature file the indexes list reads the same way, so an agent finds
// a recipe's preconditions, commands, and traps where it expects them, and every link between the
// skill's files leads somewhere.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const skill = fileURLToPath(new URL("..", import.meta.url));
const features = join(skill, "features");
const indexes = [join(features, "README.md"), join(features, "music", "README.md")];
const SECTIONS = ["Sub-features", "How to get to it (user POV)", "Driving it with verify-media", "Gotchas"];

// The local Markdown files a document links to, as absolute paths.
const links = (file, text = readFileSync(file, "utf8")) =>
  [...text.matchAll(/\]\(([^)#:\s]+\.md)(?:#[^)]*)?\)/g)].map((match) => resolve(dirname(file), match[1]));

const featureFiles = indexes.flatMap((index) => {
  const list = readFileSync(index, "utf8").split(/^## Features$/m)[1]?.split(/^## /m)[0] ?? "";
  return links(index, list).filter((file) => !indexes.includes(file));
});

test("each indexed feature file has a title, a paragraph, and the four sections in order", () => {
  assert.ok(featureFiles.length > 20, "the indexes list the feature files");
  for (const file of new Set(featureFiles)) {
    const name = relative(skill, file);
    const text = readFileSync(file, "utf8");
    const [intro, ...sections] = text.split(/^## /m);
    assert.match(intro, /^# .+\n\n\S/, `${name} starts with an H1 and a paragraph`);
    assert.deepEqual(
      sections.map((section) => section.slice(0, section.indexOf("\n"))),
      SECTIONS,
      `${name} has exactly these H2 sections, in order`,
    );
    assert.match(sections[2], /^.+\n\nPreconditions:/, `${name}'s driving section starts with Preconditions:`);
  }
});

const featureDocs = readdirSync(features, { recursive: true })
  .filter((file) => file.endsWith(".md"))
  .map((file) => join(features, file));

test("every file under features/ is linked from SKILL.md or an index", () => {
  const linked = new Set([join(skill, "SKILL.md"), ...indexes].flatMap((file) => links(file)));
  for (const path of featureDocs) {
    if (!indexes.includes(path)) assert.ok(linked.has(path), `${relative(skill, path)} is linked from SKILL.md or an index`);
  }
});

// A heading's anchor as GitHub writes it: lower case, punctuation dropped, spaces to hyphens.
const anchor = (heading) =>
  heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, "")
    .replaceAll(" ", "-");

test("every link in the skill's prose names a file and heading that exist", () => {
  for (const file of [join(skill, "SKILL.md"), ...featureDocs]) {
    for (const [, target, hash] of readFileSync(file, "utf8").matchAll(/\]\(([^)#:\s]+\.md)(?:#([^)]*))?\)/g)) {
      const path = resolve(dirname(file), target);
      const where = `${relative(skill, file)} links ${target}${hash ? `#${hash}` : ""}`;
      assert.ok(existsSync(path), `${where}, which does not exist`);
      if (!hash) continue;
      const headings = [...readFileSync(path, "utf8").matchAll(/^#+ (.+)$/gm)].map((match) => anchor(match[1]));
      assert.ok(headings.includes(hash), `${where}, which has no such heading`);
    }
  }
});
