import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  BUILDS,
  casesOf,
  changedEncodes,
  CODECS,
  compareMarkdown,
  COLUMNS,
  engineTotals,
  fromTsv,
  keyframesAt,
  parsePackets,
  parseSsim,
  parseTimes,
  parseVmaf,
  PATHS,
  pick,
  readFdinfo,
  resultRow,
  wholeUntil,
  SCENES,
  segmentBytes,
  SIZES,
  summarize,
  toTsv,
} from "./transcode-bench.mjs";
import { loadService, plannerFor } from "./transcode-bench-plan.mjs";

const repo = resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
const ffmpeg = (...args) => spawnSync("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", ...args], { encoding: "utf8", maxBuffer: 1 << 26 });
const ffprobe = (...args) => spawnSync("ffprobe", ["-v", "error", ...args], { encoding: "utf8", maxBuffer: 1 << 26 });

let dir;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "transcode-bench-test-"));
});
after(() => rmSync(dir, { recursive: true, force: true }));

describe("the table", () => {
  test("every scene names a demo library file, a keyframe start, its height, and why it was chosen", () => {
    assert.deepEqual(SCENES.map((scene) => scene.id), ["static", "detailed", "fast", "grain", "hdr"]);
    for (const scene of SCENES) {
      assert.match(scene.file, /^(Movies|Shows)\//);
      assert.equal(scene.duration, 12);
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

  test("a choice keeps the table's order and names what it does not know", () => {
    assert.deepEqual(pick("hevc,h264", CODECS, "codec"), ["h264", "hevc"]);
    assert.deepEqual(pick(undefined, SIZES, "size"), [480, 720, 1080]);
    assert.deepEqual(pick("720", SIZES, "size"), [720]);
    assert.throws(() => pick("h264,vp9", CODECS, "codec"), /unknown codec: vp9/);
  });
});

describe("the clips", () => {
  test("a cut is whole up to the last picture before its first gap, and needs nothing dropped without one", () => {
    const frame = 1 / 24;
    const times = Array.from({ length: 10 }, (_, index) => 0.042 + index * frame);
    assert.equal(wholeUntil(times, frame), undefined);
    // Static's cut: 12.000, then 12.084, the picture between decoded past the cut.
    assert.equal(wholeUntil([11.917, 11.959, 12.0, 12.084], frame), 12.0);
    assert.equal(wholeUntil([12.137, 12.22, 12.304], 1001 / 24000), 12.137);
  });
});

describe("CPU and GPU time", () => {
  test("bash's times count a child's own children, as a sandboxed ffmpeg is", () => {
    const result = spawnSync("bash", ["-c", 'bash -c "i=0; while ((i < 400000)); do ((i++)); done"; times'], { encoding: "utf8" });
    const cpu = parseTimes(result.stdout);
    assert.ok(cpu !== undefined && cpu.user > 0.05, result.stdout);
    assert.deepEqual(parseTimes("0m0.001s 0m0.002s\n1m2.500s 0m0.250s\n"), { user: 62.5, system: 0.25 });
    assert.equal(parseTimes("0m0.001s 0m0.002s\n"), undefined);
  });

  test("engine time sums each client's last counters, once per client however many descriptors it has", () => {
    const fd = (client, video, enhance) =>
      `pos:\t0\nflags:\t02100002\ndrm-driver:\ti915\ndrm-client-id:\t${client}\ndrm-engine-render:\t0 ns\ndrm-engine-video:\t${video} ns\ndrm-engine-capacity-video:\t2\ndrm-engine-video-enhance:\t${enhance} ns\n`;
    const first = readFdinfo([fd(41, 100, 0), fd(41, 100, 0), fd(42, 10, 5)]);
    const second = readFdinfo([fd(41, 900, 40), fd(41, 900, 40)]);
    assert.deepEqual(engineTotals([first, second]), { render: 0, video: 910, "video-enhance": 45 });
    const xe = readFdinfo(["drm-driver:\txe\ndrm-client-id:\t7\ndrm-cycles-vcs:\t900\ndrm-total-cycles-vcs:\t5000\n"]);
    assert.deepEqual(engineTotals([xe]), { video: 900 });
    assert.deepEqual(engineTotals([readFdinfo(["pos:\t0\nflags:\t0\n"])]), {});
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
    assert.deepEqual(keyframesAt(packets, starts, 1 / 24), { planned: 4, keyed: 4, late: 0, missing: [] });
    assert.deepEqual(keyframesAt(unforced, starts, 1 / 24), { planned: 4, keyed: 1, late: 0, missing: [1, 2, 4] });
  });

  test("a start the plan rounded above a frame's exact time has its keyframe a frame late, which is told apart", () => {
    // A Matroska source's 1.042 against the exact 1/24 grid a restated rate gives: 1.0417, 1.0833.
    const grid = Array.from({ length: 48 }, (_, index) => ({ time: (index + 1) / 24, size: 1, key: index === 0 || index === 25 }));
    assert.deepEqual(keyframesAt(grid, [0.042, 1.042], 1 / 24), { planned: 2, keyed: 1, late: 1, missing: [] });
    assert.equal(resultRow({ build: "9", path: "qsv", codec: "h264", size: 480, scene: "hdr" }, undefined, { duration: 2, keys: keyframesAt(grid, [0.042, 1.042], 1 / 24) }).keys, "1+1 late/2");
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
    duration: 12,
    wallSeconds: 2,
    firstFragmentSeconds: 0.4,
    cpu: { user: 1.5, system: 0.3 },
    engines: { video: 6e9, "video-enhance": 1.2e9, render: 0 },
    frames: 288,
    segments: [
      { start: 0, end: 1, bytes: 750_000, bitsPerSecond: 6_000_000 },
      { start: 1, end: 12, bytes: 3_750_000, bitsPerSecond: 3_000_000 * (10 / 11) },
    ],
    keys: { planned: 6, keyed: 6, late: 0, missing: [] },
    vmaf: { mean: 91.234, p5: 85.5, min: 80, frames: 288 },
    ssim: { mean: 0.98765, frames: 288 },
    sha: "abc",
  };

  test("a row says what ran and what it measured, per second of video", () => {
    const row = resultRow(testCase, plan, measured);
    assert.deepEqual(Object.keys(row), COLUMNS);
    assert.equal(row.status, "ok");
    assert.equal(row.avg_kbps, "3000");
    assert.equal(row.peak_kbps, "6000");
    assert.equal(row.peak_cap, "2.00");
    assert.equal(row.keys, "6/6");
    assert.equal(row.fps, "144");
    assert.equal(row.cpu_s, "0.15");
    assert.equal(row.gpu_video_s, "0.500");
    assert.equal(row.gpu_enhance_s, "0.100");
    assert.equal(row.vmaf, "91.23");
  });

  test("a refused or failed encode leaves its measures empty, never zero", () => {
    const row = resultRow(testCase, undefined, { status: "refused: no-transcode-target", duration: 12 });
    assert.equal(row.status, "refused: no-transcode-target");
    for (const column of ["vmaf", "ssim", "avg_kbps", "peak_cap", "fps", "cpu_s", "gpu_video_s", "keys", "first_s"]) assert.equal(row[column], "", column);
  });

  test("TSV keeps every row, and two runs compare per build, path, codec, and size", () => {
    const before = [resultRow(testCase, plan, measured), resultRow({ ...testCase, scene: "static" }, plan, { ...measured, vmaf: { ...measured.vmaf, mean: 95 } })];
    assert.deepEqual(fromTsv(toTsv(before)), before);
    const afterRows = [
      resultRow(testCase, plan, { ...measured, segments: measured.segments.map((segment) => ({ ...segment, bytes: segment.bytes / 2, bitsPerSecond: segment.bitsPerSecond / 2 })), sha: "def" }),
      before[1],
    ];
    const [line] = summarize(before);
    assert.equal(line.scenes, 2);
    assert.equal(line.vmaf.toFixed(2), ((91.234 + 95) / 2).toFixed(2));
    const table = compareMarkdown(before, afterRows);
    assert.match(table, /\| 9 \| qsv \| hevc \| 720 \| 93\.1 → 93\.1 \| 91\.2 → 91\.2 \| 3000 → 2250 \| -25 % \| 2\.00 → 2\.00 \|/);
    assert.deepEqual(changedEncodes(before, afterRows).map((row) => row.scene), ["fast"]);
  });
});

describe("planning with the service's own code", () => {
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
