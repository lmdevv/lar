import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import "./lib/scorer-ffmpeg.mjs";
import {
  BUILDS,
  casesOf,
  changedEncodes,
  CODECS,
  compareMarkdown,
  cpuQuotaOf,
  COLUMNS,
  engineTotals,
  fromTsv,
  compareNotes,
  firstPictureTime,
  incomparable,
  keyframesAt,
  median,
  encodesOnPath,
  parseBenchmark,
  parsePackets,
  parseSsim,
  parseVmaf,
  PATHS,
  pick,
  positiveInteger,
  readFdinfo,
  resultRow,
  SCENES,
  segmentBytes,
  SIZES,
  summarize,
  summaryMarkdown,
  toTsv,
} from "./transcode-bench.mjs";
import { firstRun, loadService, placeboRefused, plannerFor } from "./transcode-bench-plan.mjs";

const repo = resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
const ffmpeg = (...args) => spawnSync("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", ...args], { encoding: "utf8", maxBuffer: 1 << 26 });
const ffprobe = (...args) => spawnSync("ffprobe", ["-v", "error", ...args], { encoding: "utf8", maxBuffer: 1 << 26 });

let dir;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "transcode-bench-test-"));
});
after(() => rmSync(dir, { recursive: true, force: true }));

describe("the table", () => {
  test("every scene names a demo library file, a keyframe start, a span of whole groups near 12 s, its height, and why it was chosen", () => {
    assert.deepEqual(SCENES.map((scene) => scene.id), ["static", "detailed", "fast", "grain", "hdr"]);
    for (const scene of SCENES) {
      assert.match(scene.file, /^(Movies|Shows)\//);
      assert.ok(scene.duration >= 10.5 && scene.duration <= 12.5, scene.id);
      assert.ok(scene.height > 0 && scene.why.length > 20, scene.id);
    }
    assert.deepEqual(SCENES.filter((scene) => scene.hdr).map((scene) => scene.id), ["hdr"]);
  });

  test("cases run build by build and path by path, and a size that repeats a smaller one's picture is left out", () => {
    const cases = casesOf({ builds: BUILDS, paths: Object.keys(PATHS), codecs: CODECS, sizes: SIZES, scenes: SCENES.map((scene) => scene.id) });
    // The 720-line grain scene comes out the same under the 720 and the 1080 cap.
    assert.equal(cases.length, 2 * 3 * 3 * (3 * 5 - 1));
    assert.deepEqual(cases[0], { build: "7.1", path: "cpu", codec: "h264", size: 480, scene: "static" });
    assert.equal(cases.find((each) => each.scene === "grain" && each.size === 1080), undefined);
    assert.ok(cases.some((each) => each.scene === "grain" && each.size === 720));
    assert.equal(cases.findIndex((each) => each.build === "9") > cases.findLastIndex((each) => each.build === "7.1"), true);
  });

  test("a choice keeps the table's order and names what it does not know; counts are whole and positive", () => {
    assert.deepEqual(pick("hevc,h264", CODECS, "codec"), ["h264", "hevc"]);
    assert.deepEqual(pick(undefined, SIZES, "size"), [480, 720, 1080]);
    assert.deepEqual(pick("720", SIZES, "size"), [720]);
    assert.throws(() => pick("h264,vp9", CODECS, "codec"), /unknown codec: vp9/);
    assert.equal(positiveInteger("3", "jobs"), 3);
    for (const text of ["0", "-1", "1.5", "abc", ""]) assert.throws(() => positiveInteger(text, "jobs"), /--jobs takes a whole number/);
  });

  test("a GPU path's row is its own when its encode runs there, whatever its chain runs elsewhere", () => {
    assert.equal(encodesOnPath("decode.qsv scale.qsv encode.qsv.hevc", "qsv"), true);
    assert.equal(encodesOnPath("decode.vaapi tonemap.vaapi.placebo encode.vaapi.av1", "vaapi"), true);
    // The HDR chain the service prefers on a GPU, libplacebo between two moves, and a CPU decode.
    assert.equal(encodesOnPath("decode.qsv scale.qsv move.qsv>cpu tonemap.qsv.placebo move.cpu>qsv encode.qsv.hevc", "qsv"), true);
    assert.equal(encodesOnPath("decode.cpu move.cpu>qsv scale.qsv encode.qsv.hevc", "qsv"), true);
    // A GPU path planned on the CPU is not its path's row; the CPU path's chain is.
    assert.equal(encodesOnPath("decode.cpu scale.cpu encode.cpu.hevc", "qsv"), false);
    assert.equal(encodesOnPath("decode.cpu scale.cpu encode.cpu.hevc", "cpu"), true);
  });
});

describe("CPU and GPU time", () => {
  test("the encode's own time comes from ffmpeg's benchmark line, which the log level must let through", () => {
    const run = spawnSync("ffmpeg", ["-benchmark", "-hide_banner", "-nostdin", "-nostats", "-v", "info", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=24:d=2", "-c:v", "libx264", "-preset", "ultrafast", "-f", "null", "-"], { encoding: "utf8" });
    const bench = parseBenchmark(run.stderr);
    assert.ok(bench !== undefined && bench.real > 0 && bench.user + bench.system > 0, run.stderr.slice(-500));
    assert.deepEqual(parseBenchmark("x\nbench: utime=1.250s stime=0.125s rtime=0.500s\nbench: maxrss=1KiB\n"), { user: 1.25, system: 0.125, real: 0.5 });
    assert.equal(parseBenchmark("bench: maxrss=1KiB\n"), undefined);
    assert.equal(median([3, 1, 2]), 2);
    assert.equal(median([4, 1]), 2.5);
    assert.ok(Number.isNaN(median([Number.NaN])));
  });

  test("engine time sums each client's last nanoseconds, once per client however many descriptors it has; none read, or cycles, is no time", () => {
    const fd = (client, video, enhance) =>
      `pos:\t0\nflags:\t02100002\ndrm-driver:\ti915\ndrm-client-id:\t${client}\ndrm-engine-render:\t0 ns\ndrm-engine-video:\t${video} ns\ndrm-engine-capacity-video:\t2\ndrm-engine-video-enhance:\t${enhance} ns\n`;
    const first = readFdinfo([fd(41, 100, 0), fd(41, 100, 0), fd(42, 10, 5)]);
    const second = readFdinfo([fd(41, 900, 40), fd(41, 900, 40)]);
    assert.deepEqual(engineTotals([first, second]), { nanoseconds: { render: 0, video: 910, "video-enhance": 45 } });
    const xe = readFdinfo(["drm-driver:\txe\ndrm-client-id:\t7\ndrm-cycles-vcs:\t9000000000\ndrm-total-cycles-vcs:\t50000000000\n"]);
    assert.deepEqual(engineTotals([xe]), { cycles: true });
    assert.equal(engineTotals([readFdinfo(["pos:\t0\nflags:\t0\n"])]), undefined);
    assert.equal(engineTotals([]), undefined);
  });
});

describe("the bytes", () => {
  const starts = [0, 1, 2, 4];
  let packets;
  let unforced;

  before(() => {
    const encode = (name, extra) => {
      const out = join(dir, name);
      spawnSync("mkdir", ["-p", out]);
      const run = ffmpeg(
        "-f", "lavfi", "-i", "testsrc2=s=320x240:r=24:d=6", "-c:v", "libx264", "-preset", "ultrafast", "-g", "1000", "-sc_threshold", "0",
        ...extra, "-f", "hls", "-hls_time", "0.1", "-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", "init.mp4",
        "-hls_segment_filename", join(out, "f%d.m4s"), join(out, "ffmpeg.m3u8"),
      );
      assert.equal(run.status, 0, run.stderr);
      const fragments = readdirSync(out).filter((file) => /^f\d+\.m4s$/.test(file)).toSorted((a, b) => Number(a.slice(1, -4)) - Number(b.slice(1, -4)));
      writeFileSync(join(out, "out.mp4"), Buffer.concat(["init.mp4", ...fragments].map((file) => readFileSync(join(out, file)))));
      return parsePackets(ffprobe("-select_streams", "v:0", "-show_entries", "packet=pts_time,size,flags", "-of", "csv=p=0", join(out, "out.mp4")).stdout);
    };
    packets = encode("forced", ["-force_key_frames", starts.map((start) => start.toFixed(6)).join(",")]);
    unforced = encode("unforced", []);
  });

  test("ffprobe's packets come back in presentation order with their keyframes", () => {
    assert.equal(packets.length, 144);
    assert.ok(packets.every((packet, index) => index === 0 || packet.time > packets[index - 1].time));
    assert.deepEqual(packets.filter((packet) => packet.key).map((packet) => packet.time), [0, 1, 2, 4]);
  });

  test("each planned segment holds the bytes of the packets it presents, and nothing is counted twice", () => {
    const segments = segmentBytes(packets, starts, 6);
    assert.deepEqual(segments.map((segment) => [segment.start, segment.end]), [[0, 1], [1, 2], [2, 4], [4, 6]]);
    assert.equal(segments.reduce((sum, segment) => sum + segment.bytes, 0), packets.reduce((sum, packet) => sum + packet.size, 0));
    assert.equal(segments[2].bitsPerSecond, (segments[2].bytes * 8) / 2);
  });

  test("keyframes are found at every planned start, and a start without one is named", () => {
    assert.deepEqual(keyframesAt(packets, starts, 1 / 24), { planned: 4, keyed: 4, late: 0, missing: [], extra: 0 });
    assert.deepEqual(keyframesAt(unforced, starts, 1 / 24), { planned: 4, keyed: 1, late: 0, missing: [1, 2, 4], extra: 0 });
  });

  test("a keyframe a frame late is told apart, and one that opens no segment is counted as extra", () => {
    // A Matroska source's 1.042 against the exact 1/24 grid a restated rate gives: 1.0417, 1.0833.
    const grid = Array.from({ length: 48 }, (_, index) => ({ time: (index + 1) / 24, size: 1, key: index === 0 || index === 25 }));
    assert.deepEqual(keyframesAt(grid, [0.042, 1.042], 1 / 24), { planned: 2, keyed: 1, late: 1, missing: [], extra: 0 });
    // A run's second frame keyed as well as its first.
    const second = grid.map((packet, index) => ({ ...packet, key: index === 0 || index === 1 || index === 24 }));
    assert.deepEqual(keyframesAt(second, [1 / 24, 25 / 24], 1 / 24), { planned: 2, keyed: 2, late: 0, missing: [], extra: 1 });
  });
});

describe("quality", () => {
  test("VMAF and SSIM read from libvmaf's log and ssim's stats file: an encode scores against its source, a blurred one lower", () => {
    const source = join(dir, "source.mkv");
    assert.equal(ffmpeg("-f", "lavfi", "-i", "testsrc2=s=320x240:r=24:d=1", "-c:v", "ffv1", source).status, 0);
    const scoreOf = (filters) => {
      const distorted = join(dir, `distorted-${filters.length}.mkv`);
      assert.equal(ffmpeg("-i", source, "-vf", filters, "-c:v", "libx264", "-crf", "18", distorted).status, 0);
      const vmafLog = `${distorted}.json`;
      const ssimLog = `${distorted}.ssim`;
      const run = ffmpeg(
        "-i", distorted, "-i", source, "-filter_complex",
        `[0:v]split[d1][d2];[1:v]split[r1][r2];[d1][r1]libvmaf=model=version=vmaf_v0.6.1:log_fmt=json:log_path=${vmafLog}[v];[d2][r2]ssim=stats_file=${ssimLog}[s]`,
        "-map", "[v]", "-map", "[s]", "-f", "null", "-",
      );
      assert.equal(run.status, 0, run.stderr);
      return { vmaf: parseVmaf(readFileSync(vmafLog, "utf8")), ssim: parseSsim(readFileSync(ssimLog, "utf8")) };
    };
    const clean = scoreOf("null");
    const blurred = scoreOf("gblur=sigma=3");
    assert.equal(clean.vmaf.frames, 24);
    assert.equal(clean.ssim.frames, 24);
    assert.ok(clean.vmaf.mean > 90 && clean.ssim.mean > 0.98, JSON.stringify(clean));
    assert.ok(blurred.vmaf.mean < clean.vmaf.mean - 20 && blurred.ssim.mean < clean.ssim.mean, JSON.stringify(blurred));
    assert.ok(clean.vmaf.p5 <= clean.vmaf.mean && clean.vmaf.min <= clean.vmaf.p5);
  });

  test("a log with no frames is not measured, never a score", () => {
    assert.equal(parseVmaf(JSON.stringify({ frames: [] })), undefined);
    assert.equal(parseSsim(""), undefined);
  });
});

describe("rows", () => {
  const testCase = { build: "9", path: "qsv", codec: "hevc", size: 720, scene: "fast" };
  const plan = { chain: "decode.qsv scale.qsv encode.qsv.hevc", mode: "8/cbr", width: 1728, height: 720, bitrate: 3_000_000 };
  const measured = {
    status: "ok",
    duration: 12,
    encodeSeconds: 2,
    firstFragmentSeconds: 0.4,
    steadyFps: 160,
    cpu: { user: 1.5, system: 0.3 },
    engines: { nanoseconds: { video: 6e9, "video-enhance": 1.2e9, render: 0 } },
    frames: 288,
    segments: [
      { start: 0, end: 1, bytes: 750_000, bitsPerSecond: 6_000_000 },
      { start: 1, end: 12, bytes: 3_750_000, bitsPerSecond: 3_000_000 * (10 / 11) },
    ],
    keys: { planned: 6, keyed: 6, late: 0, missing: [], extra: 0 },
    vmaf: { mean: 91.234, p5: 85.5, min: 80, frames: 288 },
    vmafScene: { mean: 88.5, p5: 80, min: 75, frames: 288 },
    ssim: { mean: 0.98765, frames: 288 },
    repair: { vmaf: 0.012, ssim: 0.00001 },
    sha: "abc",
  };

  test("a row says what ran and what it measured, per second of video", () => {
    const row = resultRow(testCase, plan, measured);
    assert.deepEqual(Object.keys(row), COLUMNS);
    assert.equal(row.status, "ok");
    assert.equal(row.seconds, "12.000");
    assert.equal(row.avg_kbps, "3000");
    assert.equal(row.peak_kbps, "6000");
    assert.equal(row.peak_cap, "2.00");
    assert.equal(row.keys, "6/6");
    assert.equal(row.fps, "144");
    assert.equal(row.steady_fps, "160");
    assert.equal(row.cpu_s, "0.15");
    assert.equal(row.gpu_video_s, "0.500");
    assert.equal(row.gpu_enhance_s, "0.100");
    assert.equal(row.vmaf, "91.23");
    assert.equal(row.repaired, "0.01");
    assert.equal(row.same_bytes, "");
    assert.equal(resultRow(testCase, plan, { ...measured, sameBytes: false }).same_bytes, "no");
  });

  test("a row that did not run, or failed, keeps no measure, whatever was measured before it failed", () => {
    const refused = resultRow(testCase, undefined, { status: "refused: no-transcode-target", duration: 12 });
    const failed = resultRow(testCase, plan, { ...measured, status: "failed: the output holds 287 pictures of the scene's 288" });
    const off = resultRow(testCase, { ...plan, chain: "decode.cpu scale.cpu encode.cpu.hevc" }, { status: "not-on-path: decode.cpu scale.cpu encode.cpu.hevc", duration: 12 });
    assert.equal(off.chain, "decode.cpu scale.cpu encode.cpu.hevc");
    for (const row of [refused, failed, off]) {
      for (const column of ["seconds", "vmaf", "ssim", "avg_kbps", "peak_cap", "fps", "cpu_s", "gpu_video_s", "keys", "first_s", "bytes_sha"]) assert.equal(row[column], "", `${row.status}: ${column}`);
    }
  });

  test("an ok row missing a measure fails naming it: engine time never read on a GPU path, the benchmark line, the SSIM", () => {
    assert.equal(resultRow(testCase, plan, { ...measured, engines: undefined }).status, "failed: not measured: gpu_video_s, gpu_enhance_s, gpu_render_s");
    assert.equal(resultRow(testCase, plan, { ...measured, cpu: undefined, encodeSeconds: undefined }).status, "failed: not measured: fps, cpu_s");
    const noSsim = resultRow(testCase, plan, { ...measured, ssim: undefined });
    assert.equal(noSsim.status, "failed: not measured: ssim");
    // VMAF at the scene's size decides a rate change: a row without it is no measurement.
    assert.equal(resultRow(testCase, plan, { ...measured, vmafScene: undefined }).status, "failed: not measured: vmaf_scene");
    assert.equal(noSsim.vmaf, "");
    // The CPU path has no engine time; a driver that counts cycles gives none that is time.
    const cpu = resultRow({ ...testCase, path: "cpu" }, { ...plan, chain: "decode.cpu scale.cpu encode.cpu.hevc" }, { ...measured, engines: undefined });
    assert.deepEqual([cpu.status, cpu.gpu_video_s], ["ok", ""]);
    const xe = resultRow(testCase, plan, { ...measured, engines: { cycles: true } });
    assert.deepEqual([xe.status, xe.gpu_video_s], ["ok", ""]);
  });

  /** A run's rows for two scenes and the HDR one, with `change` applied to some. */
  const rowsOf = (change = {}) =>
    ["static", "fast", "hdr"].map((scene) =>
      resultRow({ ...testCase, scene }, plan, {
        ...measured,
        vmaf: { ...measured.vmaf, mean: { static: 96, fast: 78, hdr: 70 }[scene] },
        ...(change[scene] ?? {}),
      }),
    );

  test("the summary means only the SDR scenes that measured, says how many of how many, names the rest, and keeps the HDR scene apart", () => {
    const [whole] = summarize(rowsOf());
    assert.deepEqual([whole.scenes, whole.of, whole.left, whole.vmaf, whole.worstVmaf, whole.hdrVmaf], [2, 2, [], 87, 78, 70]);
    const [line] = summarize(rowsOf({ fast: { status: "failed: the output holds 287 pictures of the scene's 288" } }));
    assert.deepEqual([line.scenes, line.of, line.left, line.vmaf], [1, 2, ["fast"], 96]);
    assert.match(summaryMarkdown(rowsOf({ fast: { status: "failed: x" } })), /\| 9 \| qsv \| hevc \| 720 \| 1 of 2 \| 96\.0 \|.*\| 70\.0 \| fast \|$/m);
  });

  test("two runs compare over the scenes both measured, name what one left out, and print a chain or mode that changed", () => {
    const before = rowsOf();
    // The hard scene failed after: nothing either run measured changed, and it reads so.
    const lost = compareMarkdown(before, rowsOf({ fast: { status: "failed: the output holds 287 pictures of the scene's 288" } }));
    assert.match(lost, /\| 9 \| qsv \| hevc \| 720 \| 1 \| 96\.0 → 96\.0 \| 96\.0 → 96\.0 \| 88\.5 → 88\.5 \| 3000 → 3000 \| \+0 % \|.*\| fast \(after\) \|$/m);
    // The after run planned the CPU chain on the Quick Sync path: a failure, not a gain.
    const cpuChain = { chain: "decode.cpu scale.cpu encode.cpu.hevc" };
    const fellBack = ["static", "fast", "hdr"].map((scene) => resultRow({ ...testCase, scene }, { ...plan, ...cpuChain }, { status: `not-on-path: ${cpuChain.chain}`, duration: 12 }));
    assert.match(compareMarkdown(before, fellBack), /\| 9 \| qsv \| hevc \| 720 \| 0 \| — → — \|.*\| chain decode\.qsv scale\.qsv encode\.qsv\.hevc → decode\.cpu scale\.cpu encode\.cpu\.hevc \| static \(after\), fast \(after\) \|$/m);
    // Another rate control mode is what the next change compares, and it says so.
    const icq = ["static", "fast", "hdr"].map((scene) => resultRow({ ...testCase, scene }, { ...plan, mode: "8/icq" }, { ...measured, vmaf: { ...measured.vmaf, mean: 95 } }));
    assert.match(compareMarkdown(before, icq), /\| 9 \| qsv \| hevc \| 720 \| 2 \| 87\.0 → 95\.0 \|.*\| mode 8\/cbr → 8\/icq \|  \|$/m);
    // A lower bitrate cap and another output size, the next change's own subjects, read so too.
    const lower = ["static", "fast", "hdr"].map((scene) => resultRow({ ...testCase, scene }, { ...plan, bitrate: 2_400_000, width: 1280 }, measured));
    assert.match(compareMarkdown(before, lower), /^\| 9 \| qsv \| hevc \| 720 \| 2 \| .* \| output 1728x720 → 1280x720; cap_kbps 3000 → 2400 \|  \|$/m);
    assert.deepEqual(fromTsv(toTsv(before)), before);
    assert.deepEqual(changedEncodes(before, rowsOf({ fast: { sha: "def" } })).map((row) => row.scene), ["fast"]);
  });

  test("runs whose scenes, builds, scorer, CPUs, kernel, GPU driver, library, repeats, or tool differ do not compare", () => {
    const host = { cpu: "Ryzen", usableCpus: 32, cpuQuota: null, kernel: "6.18.63" };
    const device = { node: "/dev/dri/renderD128", userDriver: "Intel iHD driver - 25.2.3" };
    const environment = {
      scenes: [{ id: "fast", pictureSha: "aa", fileSha: "f0", firstTime: 0.041, cutBy: "the ffmpeg of ghcr.io/lmdevv/lar:main" }],
      builds: { "7.1": { version: "ffmpeg version 7.1.5", imageId: "b0" }, 9: { version: "ffmpeg version 9.0.1", store: "/nix/store/r4" } },
      scorer: { version: "ffmpeg version 9.0.1", vmafModel: "vmaf_v0.6.1" },
      host,
      devices: { "7.1 qsv": { devices: [device] } },
      library: "ghcr.io/lmdevv/media-demo-library:v1",
      repeat: 1,
      tool: { revision: "12372037" },
    };
    assert.deepEqual(incomparable(environment, structuredClone(environment)), []);
    const other = { ...environment, scenes: [{ id: "fast", pictureSha: "bb" }], builds: { ...environment.builds, "7.1": { version: "ffmpeg version 7.1.5", imageId: "c1" } } };
    assert.deepEqual(incomparable(environment, other), ["scene fast holds other pictures (aa → bb)", "build 7.1 comes from another image (b0 → c1)"]);
    // The same pictures cut by another ffmpeg start at another time, and the keyframes follow it.
    const recut = { ...environment, scenes: [{ ...environment.scenes[0], fileSha: "f1", firstTime: 0.041667, cutBy: "ffmpeg version 9.0.1" }] };
    assert.deepEqual(incomparable(environment, recut), [
      "scene fast is another file of the same pictures (first picture at 0.041 → 0.041667 s, cut by the ffmpeg of ghcr.io/lmdevv/lar:main → ffmpeg version 9.0.1)",
    ]);
    for (const [changed, problem] of [
      [{ host: { ...host, cpu: "Core" } }, /^another CPU/],
      [{ host: { ...host, usableCpus: 4 } }, /^another count of CPUs the run could use \(32 → 4\)$/],
      [{ host: { ...host, cpuQuota: 2 } }, /^another CPU quota \(null → 2\)$/],
      [{ host: { ...host, kernel: "6.19.1" } }, /^another kernel/],
      [{ devices: { "7.1 qsv": { devices: [{ ...device, userDriver: "Intel iHD driver - 26.3.5" }] } } }, /^another GPU user driver/],
      [{ library: "folder /media" }, /^another library/],
      [{ repeat: 3 }, /^another --repeat \(1 → 3\)$/],
      [{ tool: { revision: "4f00d1e5" } }, /^another revision of this tool/],
      [{ scorer: { ...environment.scorer, ffmpeg: "/nix/store/other-ffmpeg-full-9.0.2-bin/bin/ffmpeg" } }, /^another scorer build/],
      [{ devices: { "7.1 qsv": { devices: [{ ...device, kernelDriver: "xe" }] } } }, /^another GPU or kernel driver/],
      [{ devices: { "7.1 qsv": { devices: [{ ...device, pci: "8086:56a6 rev 05" }] } } }, /^another GPU or kernel driver/],
      [{ tool: { ...environment.tool, dirty: true } }, /^the second run used this tool with uncommitted changes/],
    ]) {
      const problems = incomparable(environment, { ...environment, ...changed });
      assert.equal(problems.length, 1, JSON.stringify(problems));
      assert.match(problems[0], problem);
    }
  });

  test("a run made with uncommitted changes to this tool compares only when asked, naming the side", () => {
    const environment = { tool: { revision: "12372037", dirty: false } };
    const edited = { tool: { revision: "12372037", dirty: true } };
    assert.deepEqual(incomparable(edited, environment), ["the first run used this tool with uncommitted changes (--allow-dirty sets them side by side anyway)"]);
    assert.deepEqual(incomparable(edited, edited), ["both runs used this tool with uncommitted changes (--allow-dirty sets them side by side anyway)"]);
    assert.deepEqual(incomparable(edited, environment, { dirty: true }), []);
  });

  test("a comparison set side by side with --allow-dirty says above it which run was edited", () => {
    const environment = { tool: { revision: "12372037", dirty: false } };
    const edited = { tool: { revision: "12372037", dirty: true } };
    assert.deepEqual(compareNotes(environment, edited), ["The second run used this tool with uncommitted changes: its figures may come from code no commit holds."]);
    assert.deepEqual(compareNotes(edited, environment), ["The first run used this tool with uncommitted changes: its figures may come from code no commit holds."]);
    assert.deepEqual(compareNotes(edited, edited), ["Both runs used this tool with uncommitted changes: their figures may come from code no commit holds."]);
    assert.deepEqual(compareNotes(environment, environment), []);
  });

  test("a build's Mesa shader cache cold in one run and warm in the other is said above the comparison", () => {
    const warm = { builds: { 9: { version: "ffmpeg version 9.0.2", shaderCacheFiles: 36 } } };
    const cold = { builds: { 9: { version: "ffmpeg version 9.0.2", shaderCacheFiles: 0 } } };
    assert.deepEqual(compareNotes(cold, warm), ["build 9's Mesa shader cache was cold in the first run and warm (36 files) in the second: `first s` on its GPU paths moves with it."]);
    assert.deepEqual(compareNotes(warm, warm), []);
  });

  test("the first picture's time reads with or without the comma ffprobe adds after a frame with side data", () => {
    assert.equal(firstPictureTime("0.083000,\n0.125000,\n"), 0.083);
    assert.equal(firstPictureTime("0.041667\n"), 0.041667);
  });

  test("a cgroup's CPU quota reads in CPUs, and none where it sets none", () => {
    assert.equal(cpuQuotaOf("200000 100000\n"), 2);
    assert.equal(cpuQuotaOf("max 100000\n"), null);
    assert.equal(cpuQuotaOf(""), null);
  });
});

describe("planning with the service's own code", () => {
  test("a libplacebo tone map its own probe rejected fails the row; one the Vulkan device check refused, for a GPU the host lacks, does not", () => {
    const key = "tonemap.qsv.placebo:pq";
    const rejected = { key, status: "unsupported", evidence: [{ outcome: "rejected", detail: "Error initializing filters" }] };
    const noGpu = { key, status: "unsupported", evidence: [{ outcome: "rejected", detail: "no Vulkan device", vulkan: { found: false } }] };
    const other = { key: "tonemap.qsv:pq", status: "unsupported", evidence: [{ outcome: "rejected", detail: "x" }] };
    assert.equal(
      placeboRefused([other, rejected]),
      "libplacebo's tone map was rejected by its probe, ffmpeg failing rather than a GPU missing (tonemap.qsv.placebo:pq: Error initializing filters)",
    );
    assert.equal(placeboRefused([noGpu, other]), undefined);
    assert.equal(placeboRefused([{ ...rejected, status: "verified" }]), undefined);
  });

  test("the first run's command sets every field the service's HlsCommand declares, as a session's first run does", async () => {
    const declared = readFileSync(join(repo, "apps/media/src/playback/transcode-command.ts"), "utf8");
    const block = /^export interface HlsCommand \{\n([\s\S]*?)\n\}/m.exec(declared)?.[1] ?? "";
    const fields = [...block.matchAll(/^ {2}readonly (\w+)\??:/gm)].map((match) => match[1]);
    assert.ok(fields.length > 10, block);
    const service = await loadService(repo);
    const command = firstRun({
      service,
      clip: "/clips/a.mkv",
      probe: { startSeconds: 0.042 },
      video: { index: 0, codec: "h264" },
      encode: {},
      segmentPlan: { starts: [0.042, 1.042], end: 6 },
      files: {},
      outputDirectory: "/runs/a",
    });
    assert.deepEqual(Object.keys(command).toSorted(), fields.toSorted());
    assert.deepEqual([command.sourceStart, command.from, command.segmentStarts, command.previousStart], [0.042, 0.042, [0.042, 1.042], undefined]);
  });

  test("the capability service on this build plans a CPU HEVC encode and renders the service's arguments", async () => {
    const clip = join(dir, "plan.mkv");
    assert.equal(ffmpeg("-f", "lavfi", "-i", "testsrc2=s=1280x720:r=24:d=6", "-c:v", "libx264", "-g", "48", "-pix_fmt", "yuv420p", clip).status, 0);
    const which = (tool) => spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
    const service = await loadService(repo);
    const planner = await plannerFor(service, { ffmpeg: which("ffmpeg"), ffprobe: which("ffprobe"), hardware: "none", dataDir: join(dir, "data"), device: "/dev/dri/renderD128" });
    try {
      const stat = statSync(clip);
      const plan = await planner.plan({ clip, codec: "hevc", maxHeight: 480, sizeBytes: stat.size, modifiedAtMs: Math.round(stat.mtimeMs), outputDirectory: join(dir, "out") });
      assert.equal(plan.chain, "decode.cpu scale.cpu encode.cpu.hevc");
      assert.deepEqual([plan.width, plan.height], [852, 480]);
      assert.deepEqual(plan.starts, [0, 1, 2, 4]);
      const args = plan.args.join(" ");
      assert.match(args, /-c:v libx265 .*-maxrate 1500000 /);
      assert.match(args, /-force_key_frames 0\.000000,1\.000000,2\.000000,4\.000000 /);
      assert.ok(plan.args.at(-1).endsWith(join(dir, "out", "ffmpeg.m3u8")));
    } finally {
      await planner.close();
    }
  });
});
