import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, test } from "node:test";

import { parseSiti, rank, stretchOf, TITLES, windowsOf } from "./transcode-bench-scenes.mjs";

describe("choosing the scenes", () => {
  test("ffmpeg's siti metadata reads back as each frame's time, SI, and TI", () => {
    const result = spawnSync(
      "ffmpeg",
      ["-hide_banner", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=24:d=1", "-vf", "siti,metadata=print:file='pipe\\:1'", "-f", "null", "-"],
      { encoding: "utf8" },
    );
    const frames = parseSiti(result.stdout);
    assert.equal(frames.length, 24, result.stderr);
    assert.equal(frames[1].time.toFixed(3), (1 / 24).toFixed(3));
    assert.ok(frames.every((frame) => frame.si > 0) && frames.slice(1).every((frame) => frame.ti > 0));
  });

  test("a stretch's TI leaves out its first frame and its cut frames, which it counts", () => {
    const frames = [0, 5, 5, 5, 90, 5, 5].map((ti, index) => ({ time: index / 24, si: 40 + index, ti }));
    assert.deepEqual(stretchOf(frames), { si: 43, ti: 5, cuts: 1, minSi: 40 });
  });

  test("windows lie inside a title's pictured time, and each corner ranks its own way", () => {
    const frames = Array.from({ length: 24 * 300 }, (_, index) => {
      const time = index / 24;
      return { time, si: time < 100 ? 30 : 90, ti: time < 100 ? 2 : 20 };
    });
    const windows = windowsOf("cosmos", frames);
    assert.equal(windows[0].start, TITLES.cosmos.pictured[0]);
    assert.ok(windows.every((window) => window.start + 12 <= 300));
    const corners = rank(windows);
    assert.equal(corners.static[0].ti, 2);
    assert.equal(corners.detailed[0].si, 90);
    assert.equal(corners.fast[0].ti, 20);
    assert.deepEqual(corners.grain, []);
  });
});
