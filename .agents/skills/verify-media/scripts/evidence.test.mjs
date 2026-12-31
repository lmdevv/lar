import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { standInEnv } from "./lib/test-shell.mjs";

const evidenceJs = fileURLToPath(new URL("evidence.mjs", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "evidence-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

describe("evidence", () => {
  const root = join(scratch, "evidence-root");
  const run = "evidence-test";
  const evidence = join(root, "captures", "verify", run);
  const evidenceCommand = (...args) =>
    spawnSync("node", [evidenceJs, ...args, "--root", root, "--run", run, "--evidence", evidence], {
      cwd: root,
      encoding: "utf8",
    });

  before(() => {
    mkdirSync(join(evidence, "before"), { recursive: true });
    mkdirSync(join(evidence, "after", "music"), { recursive: true });
    const frame = (file) =>
      execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=320x240", "-frames:v", "1", file]);
    frame(join(evidence, "before", "home.png"));
    frame(join(evidence, "after", "home.png"));
    execFileSync("ffmpeg", [
      "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=320x240:duration=1", "-c:v", "mpeg4",
      join(evidence, "after", "music", "play.mp4"),
    ]);
  });

  test("publishes one block with both apps' captures", () => {
    assert.equal(evidenceCommand("clear").status, 0);
    const movies = evidenceCommand("add", "--label", "Movies home", "--before", "captures/verify/evidence-test/before/home.png",
      "--after", "captures/verify/evidence-test/after/home.png");
    assert.equal(movies.status, 0, movies.stderr);
    const music = evidenceCommand("add", "--label", "Music plays a song", "--after", "captures/verify/evidence-test/after/music/play.mp4");
    assert.equal(music.status, 0, music.stderr);

    const published = evidenceCommand("publish", "--dry-run");
    assert.equal(published.status, 0, published.stderr);
    assert.equal(published.stdout.split("<!-- verify-media:start -->").length, 2, "one start marker");
    assert.equal(published.stdout.split("<!-- verify-media:end -->").length, 2, "one end marker");
    assert.match(published.stdout, /\| Movies home \| !\[Before: Movies home\]\(\.\/captures\/verify\/evidence-test\/before\/home\.png\)/);
    assert.match(published.stdout, /\*\*Music plays a song\*\*[\s\S]*!\[After: Music plays a song\]\(\.\/captures\/verify\/evidence-test\/pr\/01-after\.mp4\)/);
    assert.match(published.stdout, /would attach 3 files to PR <none>/);
    // ffmpeg describes its input on stderr and exits 1 when given no output.
    const probe = spawnSync("ffmpeg", ["-hide_banner", "-i", join(evidence, "pr", "01-after.mp4")], { encoding: "utf8" });
    assert.match(probe.stderr, /Video: h264/);
  });

  test("needs a PR to publish for real", () => {
    const result = evidenceCommand("publish");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /publish needs --pr/);
  });
});

describe("evidence add", () => {
  const root = join(scratch, "add-root");
  const evidence = join(root, "captures");
  const add = (...args) =>
    spawnSync("node", [evidenceJs, "add", ...args, "--root", root, "--run", "r", "--evidence", evidence], { cwd: root, encoding: "utf8" });

  before(() => {
    mkdirSync(evidence, { recursive: true });
    for (const name of ["a.png", "a b.png", "a,b.png"]) writeFileSync(join(evidence, name), "x");
    writeFileSync(join(scratch, "outside.png"), "x");
    symlinkSync(join(scratch, "outside.png"), join(evidence, "link.png"));
  });

  test("keeps a label to one field, one cell, and one line, without HTML comment markers", () => {
    const result = add("--label", "Home |\r\n x\ty\u2028z <!-- verify-media:end --> ", "--after", "captures/a.png");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(evidence, "manifest.tsv"), "utf8"), "Home / x y z (!-- verify-media:end --)\t\tcaptures/a.png\n");
    assert.match(add("--label", " \n ", "--after", "captures/a.png").stderr, /add needs --label/);
  });

  test("refuses a file outside the repository, one linked into it too", () => {
    for (const file of ["../outside.png", join(scratch, "outside.png"), "captures/link.png"]) {
      const result = add("--label", "x", "--after", file);
      assert.equal(result.status, 1, file);
      assert.match(result.stderr, /is outside the repository/);
    }
  });

  test("refuses a name Markdown or gh would cut short", () => {
    for (const file of ["captures/a b.png", "captures/a,b.png"]) assert.match(add("--label", "x", "--after", file).stderr, /can't be attached: rename it/);
  });
});

// `gh` stands in for GitHub: it keeps the description in a file, and uploads what $FAKE_GH says.
const fakeGh = `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const body = process.env.FAKE_BODY;
if (args[1] === "view") {
  console.log(args.includes(".url") ? "https://github.com/o/r/pull/7" : readFileSync(body, "utf8"));
} else {
  const file = args[args.indexOf("--body-file") + 1];
  let text = readFileSync(file === "-" ? 0 : file, "utf8");
  const files = args.flatMap((arg, i) => (args[i - 1] === "--attach" ? [arg] : []));
  files.forEach((name, i) => {
    if (process.env.FAKE_GH === "skips-last" && i === files.length - 1) return;
    text = text.replaceAll("(" + name + ")", "(https://github.com/user-attachments/assets/" + i + ")");
  });
  if (process.env.FAKE_GH === "loses-end") text = text.replace("<!-- verify-media:end -->", "");
  writeFileSync(body, text);
}
`;

describe("evidence publish", () => {
  const root = join(scratch, "publish-root");
  const bin = join(scratch, "publish-bin");
  const evidence = join(root, "shots");
  const bodyFile = join(scratch, "body.md");
  const START = "<!-- verify-media:start -->";
  const END = "<!-- verify-media:end -->";

  before(() => {
    mkdirSync(evidence, { recursive: true });
    mkdirSync(bin);
    writeFileSync(join(bin, "package.json"), '{"type":"module"}');
    writeFileSync(join(bin, "gh"), fakeGh, { mode: 0o755 });
    for (const name of ["one.png", "two.png"]) writeFileSync(join(evidence, name), "x");
    writeFileSync(join(evidence, "manifest.tsv"), "Costs $& [new]\tshots/one.png\tshots/two.png\n");
  });

  const publish = (current, how = "") => {
    writeFileSync(bodyFile, current);
    const result = spawnSync("node", [evidenceJs, "publish", "--pr", "7", "--root", root, "--run", "r", "--evidence", evidence], {
      cwd: root,
      encoding: "utf8",
      env: { ...standInEnv(bin), FAKE_BODY: bodyFile, FAKE_GH: how },
    });
    return { ...result, body: readFileSync(bodyFile, "utf8") };
  };

  test("replaces its own section and leaves the rest of the description", () => {
    const result = publish(`Intro\n\n${START}\nold\n${END}\n\nOutro\n`);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "https://github.com/o/r/pull/7");
    assert.match(result.body, /^Intro\n\n<!-- verify-media:start -->/);
    assert.match(result.body, /<!-- verify-media:end -->\n\nOutro/);
    assert.ok(result.body.includes("| Costs $& [new] | ![Before: Costs $& (new)](https://github.com/user-attachments/assets/0) |"), result.body);
    assert.doesNotMatch(result.body, /old|\.\/shots/);
  });

  test("fails when a file outside captures/ was not uploaded, even if a label tried to inject the end marker", () => {
    const result = publish("Intro", "skips-last");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /these files were not uploaded: shots\/two\.png$/m);

    const prev = readFileSync(join(evidence, "manifest.tsv"), "utf8");
    try {
      writeFileSync(join(evidence, "manifest.tsv"), "one <!-- verify-media:end --> x\tshots/one.png\t\ntwo\t\tshots/two.png\n");
      const injected = publish("Intro", "skips-last");
      assert.equal(injected.status, 1);
      assert.match(injected.stderr, /these files were not uploaded: shots\/two\.png$/m);
      const ok = publish(injected.body);
      assert.equal(ok.status, 0, ok.stderr);
      assert.equal(ok.body.split(END).length, 2, "only one end marker remains after republish");
    } finally {
      writeFileSync(join(evidence, "manifest.tsv"), prev);
    }
  });

  test("fails when the section's markers are gone after the edit, or halved before it", () => {
    const lost = publish("Intro", "loses-end");
    assert.equal(lost.status, 1);
    assert.match(lost.stderr, /has no <!-- verify-media:start --> … <!-- verify-media:end --> section after the edit/);
    const halved = publish(`Intro\n${START}\nmine`);
    assert.equal(halved.status, 1);
    assert.match(halved.stderr, /without the other/);
    assert.equal(halved.body, `Intro\n${START}\nmine`, "the description stays as it was");
  });
});
