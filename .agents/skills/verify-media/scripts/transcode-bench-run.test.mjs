import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import "./lib/scorer-ffmpeg.mjs";
import { shellEnv } from "./lib/test-shell.mjs";
import { fromTsv } from "./transcode-bench.mjs";

const repo = resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
const runner = fileURLToPath(new URL("./transcode-bench-run.mjs", import.meta.url));
const ffmpeg9 = dirname(spawnSync("sh", ["-c", "command -v ffmpeg"], { encoding: "utf8", env: shellEnv() }).stdout.trim());

const bench = (args, extraEnv = {}) =>
  spawnSync(process.execPath, [runner, ...args], { encoding: "utf8", cwd: repo, env: { ...shellEnv(), ...extraEnv }, timeout: 300_000 });

let dir;
let rows;
let result;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "transcode-bench-run-"));
  mkdirSync(join(dir, "library", "Movies"), { recursive: true });
  const made = spawnSync("ffmpeg", [
    "-hide_banner", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=24:duration=8", "-c:v", "libx264", "-preset", "ultrafast",
    "-bf", "2", "-x264-params", "keyint=24:min-keyint=24:scenecut=0", "-pix_fmt", "yuv420p", join(dir, "library", "Movies", "made.mp4"),
  ]);
  assert.equal(made.status, 0);
  const scene = { file: "Movies/made.mp4", duration: 4, height: 720, hdr: false, why: "a made test pattern" };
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
    // Scored at the scene's own 720 lines, the 480-line output loses what that size lost.
    assert.ok(Number(row.vmaf_scene) < Number(row.vmaf) - 1, `${row.vmaf_scene} at the scene's size against ${row.vmaf} at its own`);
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
    assert.match(made.fileSha, /^[0-9a-f]{64}$/);
    assert.equal(typeof made.firstTime, "number");
    assert.match(made.cutBy, /^ffmpeg version /);
    assert.equal(results.environment.host.usableCpus > 0, true);
    assert.match(results.environment.tool.revision, /^[0-9a-f]{40}$/);
    assert.match(readFileSync(join(dir, "out", "made", "results.md"), "utf8"), /\| 9 \| cpu \| h264 \| 480 \| 1 of 2 \| .* \| between \|$/m);
  });

  test("compare sets a run beside one that measured the same pictures with the same tools, and refuses another", () => {
    // Copies of the run with the tool's state set, as the working tree's may be either.
    const results = JSON.parse(readFileSync(join(dir, "out", "made", "results.json"), "utf8"));
    const copy = (name, change) => {
      const changed = structuredClone(results);
      changed.environment.tool.dirty = false;
      change(changed);
      mkdirSync(join(dir, "out", name), { recursive: true });
      writeFileSync(join(dir, "out", name, "results.json"), JSON.stringify(changed));
      return join(dir, "out", name);
    };
    const clean = copy("clean", () => {});
    const same = bench(["compare", clean, clean]);
    assert.equal(same.status, 0, same.stderr);
    assert.match(same.stdout, /\| 9 \| cpu \| h264 \| 480 \| 1 \|/);
    const other = bench(["compare", clean, copy("other", (changed) => { changed.environment.scenes[0].pictureSha = "0".repeat(64); })]);
    assert.equal(other.status, 1);
    assert.match(other.stderr, /these runs do not compare:\n- scene made holds other pictures/);
    // A run made with uncommitted changes to this tool is refused, naming its side, unless asked.
    const edited = copy("edited", (changed) => { changed.environment.tool.dirty = true; });
    const refused = bench(["compare", clean, edited]);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /- the second run used this tool with uncommitted changes/);
    const allowed = bench(["compare", "--allow-dirty", clean, edited]);
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.match(allowed.stdout, /^The second run used this tool with uncommitted changes: its figures may come from code no commit holds\.\n/);
  });

  test("a clip whose pictures are not the source's fails its scene's rows at the cut, and an encode that slips a picture fails its row at the re-pairing", () => {
    // ffmpeg 9 as the run calls it, with one input swapped each: the cut of `tampered` copies a file
    // whose picture 60 (2.5 s, the clip's 12th) is not the library's, and the encode of `slipped`
    // reads its clip with picture 48 dropped and the last repeated. Every other call is ffmpeg's own.
    const wrapped = join(dir, "wrapped");
    mkdirSync(wrapped, { recursive: true });
    const made = (name, picture) =>
      spawnSync("ffmpeg", [
        "-hide_banner", "-nostdin", "-v", "error", "-f", "lavfi", "-i", picture, "-c:v", "libx264", "-preset", "ultrafast",
        "-bf", "2", "-x264-params", "keyint=24:min-keyint=24:scenecut=0", "-pix_fmt", "yuv420p", join(dir, name),
      ]).status;
    assert.equal(made("tampered.mp4", "testsrc2=s=1280x720:r=24:duration=8,drawbox=enable='eq(n,60)':x=0:y=0:w=64:h=64:color=red:t=fill"), 0);
    writeFileSync(
      join(wrapped, "ffmpeg"),
      [
        "#!/usr/bin/env bash",
        "args=(\"$@\")",
        'for i in "${!args[@]}"; do',
        `  if [[ "$*" == *partial-tampered-* && "\${args[$i]}" == */made.mp4 ]]; then args[$i]='${join(dir, "tampered.mp4")}'; fi`,
        '  if [[ "$*" == *" hls "* && "${args[$i]}" == */clips/slipped-* ]]; then',
        `    '${ffmpeg9}/ffmpeg' -v error -y -i "\${args[$i]}" -vf "select='not(eq(n,48))',setpts=N/(24*TB),tpad=stop=1:stop_mode=clone" -c:v libx264 -qp 0 -pix_fmt yuv420p '${join(dir, "slipped-input.mp4")}' || exit 1`,
        `    args[$i]='${join(dir, "slipped-input.mp4")}'`,
        "  fi",
        "done",
        `exec '${ffmpeg9}/ffmpeg' "\${args[@]}"`,
        "",
      ].join("\n"),
    );
    writeFileSync(join(wrapped, "ffprobe"), `#!/usr/bin/env bash\nexec '${ffmpeg9}/ffprobe' "$@"\n`);
    for (const name of ["ffmpeg", "ffprobe"]) chmodSync(join(wrapped, name), 0o755);
    const scene = { file: "Movies/made.mp4", start: 2, duration: 4, height: 720, hdr: false, why: "a made test pattern" };
    writeFileSync(join(dir, "guards.json"), JSON.stringify([{ ...scene, id: "tampered" }, { ...scene, id: "slipped" }]));
    const guarded = bench([
      "--root", repo, "--out", join(dir, "out"), "--work", join(dir, "work-guards"), "--cache", join(dir, "cache-guards"), "--label", "guards",
      "--library", join(dir, "library"), "--scene-table", join(dir, "guards.json"), "--ffmpeg9", wrapped,
      "--builds", "9", "--paths", "cpu", "--codecs", "h264", "--sizes", "480",
    ]);
    assert.equal(guarded.status, 0, guarded.stderr);
    const guardRows = fromTsv(readFileSync(join(dir, "out", "guards", "results.tsv"), "utf8"));
    const status = (id) => guardRows.find((row) => row.scene === id)?.status;
    assert.match(status("tampered"), /^failed: clip: the clip's 96 pictures are not the source's 96 from 2 s: picture 12 differs$/);
    assert.match(status("slipped"), /^failed: pictures out of place: paired with their neighbours they score [\d.]+ more VMAF at the scene's size and [\d.]+ more SSIM \(bounds [\d.]+ and [\d.]+\)$/);
  });

  test("counts and folders it cannot use stop it before any work", () => {
    const base = ["--root", repo, "--out", join(dir, "out"), "--work", join(dir, "work")];
    assert.match(bench([...base, "--jobs", "0"]).stderr, /--jobs takes a whole number of 1 or more, not "0"/);
    assert.match(bench([...base, "--repeat", "two"]).stderr, /--repeat takes a whole number/);
    assert.match(bench(["--root", repo, "--out", join(dir, "out"), "--work", join(dir, "a work,folder")]).stderr, /--work .*: use a path of letters/);
  });

  test("ignores inherited Git hook variables when inspecting the repository", () => {
    const decoy = join(dir, "decoy");
    mkdirSync(decoy);
    assert.equal(spawnSync("git", ["init", "-q", decoy], { env: shellEnv() }).status, 0);
    const isolated = bench(
      [
        "--root", repo, "--out", join(dir, "out"), "--work", join(dir, "work-hook"), "--cache", join(dir, "cache"), "--label", "hook",
        "--library", join(dir, "library"), "--scene-table", join(dir, "scenes.json"), "--ffmpeg9", ffmpeg9,
        "--builds", "9", "--paths", "cpu", "--codecs", "h264", "--sizes", "480", "--scenes", "between",
      ],
      { GIT_DIR: join(decoy, ".git"), GIT_INDEX_FILE: join(decoy, ".git", "index") },
    );
    assert.equal(isolated.status, 0, isolated.stderr);
    const hookResults = JSON.parse(readFileSync(join(dir, "out", "hook", "results.json"), "utf8"));
    assert.match(hookResults.environment.tool.revision, /^[0-9a-f]{40}$/);
  });
});
