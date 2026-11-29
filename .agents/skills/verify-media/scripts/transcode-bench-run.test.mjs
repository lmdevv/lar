import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { fromTsv } from "./transcode-bench.mjs";

const repo = resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
const runner = fileURLToPath(new URL("./transcode-bench-run.mjs", import.meta.url));
const ffmpeg9 = dirname(spawnSync("sh", ["-c", "command -v ffmpeg"], { encoding: "utf8" }).stdout.trim());

const bench = (args) => spawnSync(process.execPath, [runner, ...args], { encoding: "utf8", cwd: repo, timeout: 300_000 });

let dir;
let rows;
let result;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "transcode-bench-run-"));
  mkdirSync(join(dir, "library", "Movies"), { recursive: true });
  const made = spawnSync("ffmpeg", [
    "-hide_banner", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=24:duration=8", "-c:v", "libx264", "-preset", "ultrafast",
    "-bf", "2", "-x264-params", "keyint=24:min-keyint=24:scenecut=0", "-pix_fmt", "yuv420p", join(dir, "library", "Movies", "made.mp4"),
  ]);
  assert.equal(made.status, 0);
  const scene = { file: "Movies/made.mp4", duration: 4, height: 360, hdr: false, why: "a made test pattern" };
  writeFileSync(join(dir, "scenes.json"), JSON.stringify([{ ...scene, id: "made", start: 2 }, { ...scene, id: "between", start: 2.5, duration: 2 }]));
  result = bench([
    "--root", repo, "--out", join(dir, "out"), "--work", join(dir, "work"), "--cache", join(dir, "cache"), "--label", "made",
    "--library", join(dir, "library"), "--scene-table", join(dir, "scenes.json"), "--ffmpeg9", ffmpeg9,
    "--builds", "9", "--paths", "cpu,qsv", "--codecs", "h264", "--sizes", "480", "--device", join(dir, "no-such-render-node"),
  ]);
  rows = fromTsv(readFileSync(join(dir, "out", "made", "results.tsv"), "utf8"));
});
after(() => rmSync(dir, { recursive: true, force: true }));

describe("a run from cut to table", () => {
  test("measures the CPU encode of a cut scene: each picture paired with its own, every measure there", () => {
    assert.equal(result.status, 0, result.stderr);
    const row = rows.find((each) => each.path === "cpu" && each.scene === "made");
    assert.equal(row.status, "ok");
    assert.equal(row.chain, "decode.cpu scale.cpu encode.cpu.h264");
    assert.deepEqual([row.seconds, row.frames, row.keys], ["4.000", "96", "3/3"]);
    assert.ok(Number(row.vmaf) > 90 && Number(row.ssim) > 0.98, JSON.stringify(row));
    for (const column of ["first_s", "fps", "steady_fps", "cpu_s", "avg_kbps", "peak_cap", "bytes_sha"]) assert.notEqual(row[column], "", column);
    assert.equal(row.gpu_video_s, "");
  });

  test("a GPU path whose device is missing plans on the CPU, which is no row of that path's", () => {
    const row = rows.find((each) => each.path === "qsv" && each.scene === "made");
    assert.equal(row.status, "not-on-path: decode.cpu scale.cpu encode.cpu.h264");
    assert.deepEqual([row.vmaf, row.fps, row.avg_kbps], ["", "", ""]);
  });

  test("a scene with no keyframe at its start fails its own rows, and the others still run", () => {
    for (const row of rows.filter((each) => each.scene === "between")) assert.equal(row.status, "failed: clip: no keyframe shows at 2.5 s");
    const results = JSON.parse(readFileSync(join(dir, "out", "made", "results.json"), "utf8"));
    const made = results.environment.scenes.find((scene) => scene.id === "made");
    assert.equal(made.pictures, 96);
    assert.match(made.pictureSha, /^[0-9a-f]{64}$/);
    assert.match(results.environment.tool.revision, /^[0-9a-f]{40}$/);
    assert.match(readFileSync(join(dir, "out", "made", "results.md"), "utf8"), /\| 9 \| cpu \| h264 \| 480 \| 1 of 2 \| .* \| between \|$/m);
  });

  test("compare sets a run beside one that measured the same pictures with the same tools, and refuses another", () => {
    const same = bench(["compare", join(dir, "out", "made"), join(dir, "out", "made")]);
    assert.equal(same.status, 0, same.stderr);
    assert.match(same.stdout, /\| 9 \| cpu \| h264 \| 480 \| 1 \|/);
    const results = JSON.parse(readFileSync(join(dir, "out", "made", "results.json"), "utf8"));
    results.environment.scenes[0].pictureSha = "0".repeat(64);
    mkdirSync(join(dir, "out", "other"), { recursive: true });
    writeFileSync(join(dir, "out", "other", "results.json"), JSON.stringify(results));
    const other = bench(["compare", join(dir, "out", "made"), join(dir, "out", "other")]);
    assert.equal(other.status, 1);
    assert.match(other.stderr, /these runs do not compare:\n- scene made holds other pictures/);
  });

  test("counts and folders it cannot use stop it before any work", () => {
    const base = ["--root", repo, "--out", join(dir, "out"), "--work", join(dir, "work")];
    assert.match(bench([...base, "--jobs", "0"]).stderr, /--jobs takes a whole number of 1 or more, not "0"/);
    assert.match(bench([...base, "--repeat", "two"]).stderr, /--repeat takes a whole number/);
    assert.match(bench(["--root", repo, "--out", join(dir, "out"), "--work", join(dir, "a work,folder")]).stderr, /--work .*: use a path of letters/);
  });
});
