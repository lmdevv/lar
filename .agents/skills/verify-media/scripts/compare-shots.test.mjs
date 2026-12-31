import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { shellEnv } from "./lib/test-shell.mjs";

const compareShots = fileURLToPath(new URL("compare-shots.sh", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "compare-shots-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** A gray picture with a white line at each row of `rows`. */
const shot = (folder, name, size, rows = []) => {
  mkdirSync(folder, { recursive: true });
  const lines = rows.map((row) => `drawbox=x=0:y=${row}:w=iw:h=2:color=white:t=fill`);
  execFileSync("ffmpeg", [
    "-v", "error", "-y", "-f", "lavfi", "-i", `color=c=gray:s=${size}`, "-vf", ["format=rgb24", ...lines].join(","), "-frames:v", "1", join(folder, name),
  ]);
};

let pair = 0;
const folders = () => {
  pair += 1;
  return [join(scratch, `${pair}-before`), join(scratch, `${pair}-after`)];
};
const compare = (...args) => spawnSync(compareShots, args, { encoding: "utf8", env: shellEnv() });

describe("compare-shots.sh", () => {
  test("leaves out the status bar of a screenshot whose size it knows, and nothing of any other", () => {
    const [before, now] = folders();
    const rows = { "1206x2622": 199, "828x1792": 99, "750x1334": 39, "1620x2160": 63, "1640x2360": 63 };
    for (const [size, row] of Object.entries(rows)) {
      shot(before, `${size}.png`, size);
      shot(now, `${size}.png`, size, [row - 1]);
      shot(before, `${size}-below.png`, size);
      shot(now, `${size}-below.png`, size, [row]);
    }
    for (const size of ["2622x1206", "1280x800", "1280x2700", "1440x3000", "1179x2500"]) {
      shot(before, `${size}-below.png`, size);
      shot(now, `${size}-below.png`, size, [0]);
    }
    const result = compare(before, now);
    assert.equal(result.status, 1, result.stderr);
    for (const line of result.stdout.trim().split("\n")) {
      if (line.includes("below")) assert.match(line, /^diff .*\(a pixel moved by \d+ of 255\)$/);
      else assert.match(line, /^same /);
    }
    assert.equal(result.stdout.trim().split("\n").length, 15);
  });

  test("leaves out as much as --crop-top says", () => {
    const [before, now] = folders();
    shot(before, "a.png", "320x240");
    shot(now, "a.png", "320x240", [30]);
    assert.equal(compare(before, now).status, 1);
    const cropped = compare(before, now, "--crop-top", "32");
    assert.equal(cropped.status, 0, cropped.stderr);
    assert.equal(cropped.stdout, "same  a.png\n");
    assert.match(compare(before, now, "--crop-top", "240").stdout, /^error a\.png \(--crop-top 240 leaves nothing of 320x240\)$/m);
    assert.equal(compare(before, now, "--crop-top").status, 2);
  });

  test("reports another size as a difference before it compares a pixel", () => {
    const [before, now] = folders();
    shot(before, "a.png", "320x240");
    shot(now, "a.png", "320x200");
    const result = compare(before, now);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "diff  a.png (its size went from 320x240 to 320x200)\n");
  });

  test("fails on a file it can't read, a missing one, and a pattern that matches nothing", () => {
    const [before, now] = folders();
    shot(before, "a.png", "320x240");
    shot(before, "b.png", "320x240");
    mkdirSync(now, { recursive: true });
    writeFileSync(join(now, "a.png"), "not a picture");
    const result = compare(before, now);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /^gone {2}b\.png$/m);
    assert.match(result.stdout, /^error a\.png \(not a picture\)$/m);
    const nothing = compare(before, now, "x*.png");
    assert.equal(nothing.status, 1);
    assert.match(nothing.stderr, /nothing to compare/);
    assert.equal(compare(before, join(scratch, "nowhere")).status, 2);
  });
});
