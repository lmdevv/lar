import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

import "./lib/scorer-ffmpeg.mjs";
import {
  cutArgs,
  cutPlan,
  firstDifference,
  parseCutPackets,
  parseHashes,
  pictureHashArgs,
  REPAIR_SHIFTS,
  repairGain,
  repairOf,
  scoredStatus,
  scoreGraph,
  SSIM_REPAIR_BOUND,
  VMAF_REPAIR_BOUND,
} from "./transcode-bench-clips.mjs";
import { parseSsim, parseVmaf } from "./transcode-bench.mjs";

/** The decoded pictures' times in ffprobe's `frame=pts_time` lines (side data ends each with a comma). */
const parsePictureTimes = (text) => {
  const times = String(text)
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => Number(line.split(",")[0]));
  assert.ok(times.length > 0 && times.every(Number.isFinite), "ffprobe gave readable picture times");
  return times;
};

const ffmpeg = (...args) => spawnSync("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", ...args], { encoding: "utf8", maxBuffer: 1 << 28 });
const ffprobe = (...args) => spawnSync("ffprobe", ["-v", "error", ...args], { encoding: "utf8", maxBuffer: 1 << 28 });
const run = (args) => spawnSync("ffmpeg", ["-hide_banner", ...args], { encoding: "utf8", maxBuffer: 1 << 28 });

const packetsOf = (file) =>
  parseCutPackets(ffprobe("-select_streams", "v:0", "-show_entries", "packet=pts_time,dts_time,flags", "-of", "csv=p=0", file).stdout);

const hashesOf = (file, start, count) => parseHashes(run(pictureHashArgs(file, start, count)).stdout);

let dir;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "transcode-bench-clips-"));
});
after(() => rmSync(dir, { recursive: true, force: true }));

describe("cutting a scene", () => {
  test("a copy from a keyframe decoded more than 0.1 s before it shows starts on that keyframe, and holds the source's pictures one for one", () => {
    // 12 fps, a keyframe every 12 pictures, three B-pictures in a pyramid: decode runs two
    // pictures, 0.167 s, ahead of display.
    const source = join(dir, "reordered.mp4");
    assert.equal(
      ffmpeg(
        "-f", "lavfi", "-i", "testsrc2=s=160x90:r=12:duration=8", "-c:v", "libx264", "-preset", "ultrafast",
        "-bf", "3", "-x264-params", "b-adapt=0:b-pyramid=normal:keyint=12:min-keyint=12:scenecut=0", "-pix_fmt", "yuv420p", source,
      ).status,
      0,
    );
    const packets = packetsOf(source);
    const keyframe = packets.find((packet) => packet.key && packet.pts > 2.9);
    assert.ok(keyframe.pts - keyframe.dts > 0.1, `decoded ${keyframe.pts - keyframe.dts} s ahead`);

    const plan = cutPlan(packets, keyframe.pts, 2);
    const clip = join(dir, "reordered-cut.mp4");
    assert.equal(run(cutArgs(source, plan, clip)).status, 0);
    const clipHashes = hashesOf(clip);

    assert.equal(clipHashes.length, plan.pictures);
    assert.equal(firstDifference(clipHashes, hashesOf(source, plan.start, plan.pictures)), undefined);
  });

  test("a Matroska copy from a file that starts 2 s in ends before the next group, so none of its pictures lost a reference, and none is missing", () => {
    const source = join(dir, "groups.mkv");
    assert.equal(
      ffmpeg(
        "-f", "lavfi", "-i", "testsrc2=s=160x90:r=24000/1001:duration=8", "-c:v", "libx264", "-preset", "ultrafast",
        "-bf", "2", "-x264-params", "keyint=36:min-keyint=36:scenecut=0", "-pix_fmt", "yuv420p", "-output_ts_offset", "2", source,
      ).status,
      0,
    );
    const packets = packetsOf(source);
    assert.ok(packets[0].pts >= 2, `the file starts at ${packets[0].pts} s`);
    const keyframe = packets.find((packet) => packet.key && packet.pts > 3);
    const plan = cutPlan(packets, keyframe.pts, 2.5);
    const clip = join(dir, "groups-cut.mkv");
    assert.equal(run(cutArgs(source, plan, clip)).status, 0);

    const times = parsePictureTimes(ffprobe("-select_streams", "v:0", "-show_entries", "frame=pts_time", "-of", "csv=p=0", clip).stdout);
    const gaps = times.slice(1).filter((time, index) => time - times[index] > 1.5 * (1001 / 24000));
    assert.deepEqual(gaps, []);
    assert.ok(plan.end - plan.start >= 2.5);
    const clipHashes = hashesOf(clip);
    assert.equal(clipHashes.length, plan.pictures);
    assert.equal(firstDifference(clipHashes, hashesOf(source, plan.start, plan.pictures)), undefined);
    // A picture later is another picture: the comparison tells them apart.
    assert.notEqual(firstDifference(clipHashes, hashesOf(source, plan.start + 1001 / 24000, plan.pictures)), undefined);
  });

  test("open groups: a cut ends at the next group's leading pictures, and one from a keyframe with leading pictures is refused", () => {
    // HEVC in Matroska, open groups every 2 s from a closed one forced at 1 s: the keyframe at 3 s
    // has pictures decoded after it and shown before it, which need the group before.
    const source = join(dir, "open.mkv");
    assert.equal(
      ffmpeg(
        "-f", "lavfi", "-i", "testsrc2=s=160x90:r=24:duration=7", "-c:v", "libx265", "-force_key_frames", "1", "-forced-idr", "1",
        "-x265-params", "log-level=error:bframes=4:b-pyramid=1:keyint=48:min-keyint=48:open-gop=1:scenecut=0", "-pix_fmt", "yuv420p", source,
      ).status,
      0,
    );
    const packets = packetsOf(source);
    const [opening, closed, open] = packets.filter((packet) => packet.key);
    assert.equal(opening.dts, undefined, "Matroska gives the first packets no decode time");
    assert.deepEqual([closed.pts, open.pts], [1, 3]);
    const leading = packets.filter((packet) => packet.dts > open.dts && packet.pts < open.pts);
    assert.ok(leading.length > 0, "the keyframe at 3 s has leading pictures");

    const plan = cutPlan(packets, 1, 2);
    assert.equal(plan.end, Math.min(...leading.map((packet) => packet.pts)));
    const clip = join(dir, "open-cut.mkv");
    assert.equal(run(cutArgs(source, plan, clip)).status, 0);
    assert.equal(firstDifference(hashesOf(clip), hashesOf(source, plan.start, plan.pictures)), undefined);

    assert.throws(() => cutPlan(packets, 3, 1), /leading pictures/);
    assert.throws(() => cutPlan(packets, 0, 1), /no decode time/);
    assert.throws(() => cutPlan(packets, 1.5, 1), /no keyframe shows at 1.5/);
    assert.throws(() => cutPlan(packets, 1, 5), /no keyframe shows at or after 6/);
  });

  test("a picture decoded outside the copy and shown inside it is refused", () => {
    const packets = [
      { pts: 0, dts: -0.042, key: true },
      { pts: 1.5, dts: 0, key: false },
      { pts: 1, dts: 0.958, key: true },
      { pts: 2, dts: 1.958, key: true },
    ];
    assert.throws(() => cutPlan(packets, 1, 1), /not the ones decoded there/);
  });

});

describe("scoring an output", () => {
  /** The scorer's VMAF and SSIM of `output` against `scene`, at 160x90. */
  const scored = (output, scene, rate, shift = 0) => {
    const vmafLog = join(dir, `vmaf-${shift}.json`);
    const ssimLog = join(dir, `ssim-${shift}.txt`);
    const graph = scoreGraph({ width: 160, height: 90, hdr: false, rate, vmafLog: shift === 0 ? vmafLog : undefined, ssimLog, shift, frames: shift === 0 ? undefined : 48 });
    const maps = shift === 0 ? ["-map", "[v]", "-map", "[s]"] : ["-map", "[s]"];
    const result = ffmpeg("-i", output, "-i", scene, "-filter_complex", graph, ...maps, "-f", "null", "-");
    assert.equal(result.status, 0, result.stderr);
    return { vmaf: shift === 0 ? parseVmaf(readFileSync(vmafLog, "utf8")) : undefined, ssim: parseSsim(readFileSync(ssimLog, "utf8")) };
  };

  // A scene and the same pictures encoded near losslessly, each on the time base its container
  // gives it: a 72-picture scene of 3 s at 24000/1001 fps, a 24 or 30000/1001 fps one, or
  // `grain`'s, a cut on 1/48000 whose probed rate (23.976525822) is not the stream's.
  const sceneOf = ({ rate, container, timescale }) => {
    const scene = join(dir, `scene-${rate.replace("/", "-")}-${timescale ?? "default"}.${container}`);
    const codec = container === "mkv" ? ["-c:v", "ffv1"] : ["-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuv420p"];
    const track = timescale === undefined ? [] : ["-video_track_timescale", String(timescale)];
    assert.equal(ffmpeg("-f", "lavfi", "-i", `testsrc2=s=160x90:r=${rate}:duration=3`, ...codec, ...track, "-y", scene).status, 0);
    return scene;
  };
  const encoded = (scene, name, extra) => {
    const output = join(dir, name);
    assert.equal(ffmpeg("-i", scene, "-c:v", "libx264", "-crf", "8", "-pix_fmt", "yuv420p", ...extra, "-y", output).status, 0);
    return output;
  };
  const frames = (scene) => parsePictureTimes(ffprobe("-select_streams", "v:0", "-show_entries", "frame=pts_time", "-of", "csv=p=0", scene).stdout).length;

  for (const { scene, output, given } of [
    { scene: { rate: "24000/1001", container: "mp4", timescale: 24000 }, output: 90000, given: 24000 / 1001 },
    { scene: { rate: "24000/1001", container: "mp4", timescale: 24000 }, output: 16000, given: 24000 / 1001 },
    { scene: { rate: "24000/1001", container: "mp4", timescale: 24000 }, output: 12288, given: 24000 / 1001 },
    { scene: { rate: "24000/1001", container: "mkv" }, output: 12288, given: 24000 / 1001 },
    { scene: { rate: "24000/1001", container: "mp4", timescale: 48000 }, output: 24000, given: 23.976525821596244 },
    { scene: { rate: "30000/1001", container: "mkv" }, output: 16000, given: 30000 / 1001 },
    { scene: { rate: "24", container: "mov" }, output: 12288, given: 24 },
  ]) {
    test(`pairs each picture with its own: a ${scene.rate} fps scene in ${scene.container} on 1/${scene.timescale ?? "its own"}, an output on 1/${output}, scored at ${given.toFixed(6)} fps`, () => {
      const path = sceneOf(scene);
      const out = encoded(path, `same-${scene.rate.replace("/", "-")}-${scene.container}-${scene.timescale ?? "default"}-${output}.mp4`, ["-video_track_timescale", String(output)]);
      const { vmaf, ssim } = scored(out, path, given);
      assert.equal(vmaf.frames, frames(path));
      assert.ok(vmaf.min > 95 && vmaf.mean > 97, JSON.stringify(vmaf));
      assert.ok(ssim.mean > 0.99, JSON.stringify(ssim));
    });
  }

  test("scored at the scene's own size, an output a quarter of its pixels loses what that size lost, where at its own size it scores near the ceiling", () => {
    const scene = join(dir, "wide-scene.mkv");
    assert.equal(ffmpeg("-f", "lavfi", "-i", "testsrc2=s=640x360:r=24:duration=2", "-c:v", "ffv1", "-y", scene).status, 0);
    const small = join(dir, "small.mp4");
    assert.equal(ffmpeg("-i", scene, "-vf", "scale=320:180:flags=bicubic", "-c:v", "libx264", "-crf", "8", "-pix_fmt", "yuv420p", "-y", small).status, 0);
    const vmafAt = (sceneSize) => {
      const vmafLog = join(dir, `vmaf-${sceneSize === undefined ? "own" : "scene"}.json`);
      const graph = scoreGraph({ width: 320, height: 180, hdr: false, rate: 24, vmafLog, sceneSize });
      assert.equal(ffmpeg("-i", small, "-i", scene, "-filter_complex", graph, "-map", "[v]", "-map", "[s]", "-f", "null", "-").status, 0);
      return parseVmaf(readFileSync(vmafLog, "utf8"));
    };
    const own = vmafAt(undefined);
    const atScene = vmafAt({ width: 640, height: 360 });
    assert.equal(atScene.frames, 48);
    assert.ok(own.mean > 95, JSON.stringify(own));
    assert.ok(atScene.mean < own.mean - 10, `${String(atScene.mean)} at the scene's size against ${String(own.mean)} at its own`);
  });

  // A scene as long as the benchmark's (256 pictures at 24 fps, 10.667 s), encoded with its pictures
  // in place or reordered and scored as a run scores it at the scene's size (here the output's own),
  // in each pass re-pairing reads: what re-pairing gains, and the status it takes.
  const repairIn = (output, scene) => {
    const passes = REPAIR_SHIFTS.map((shift) => {
      const vmafLog = join(dir, `repair-vmaf${shift}.json`);
      const ssimLog = join(dir, `repair-ssim${shift}.txt`);
      const sceneSize = { width: 160, height: 90 };
      const graph = scoreGraph({ width: 160, height: 90, hdr: false, rate: 24, vmafLog, ssimLog, shift, frames: shift === 0 ? undefined : 256 - Math.abs(shift), sceneSize });
      const result = ffmpeg("-i", output, "-i", scene, "-filter_complex", graph, "-map", "[v]", "-map", "[s]", "-f", "null", "-");
      assert.equal(result.status, 0, result.stderr);
      return { shift, vmaf: parseVmaf(readFileSync(vmafLog, "utf8")), ssim: parseSsim(readFileSync(ssimLog, "utf8")) };
    });
    const byShift = (metric) => Object.fromEntries(passes.map((each) => [each.shift, each[metric].values]));
    const repair = repairOf({ vmaf: byShift("vmaf"), ssim: byShift("ssim") });
    const [own] = passes;
    const status = scoredStatus({ frames: 256 }, { vmaf: own.vmaf, vmafScene: own.vmaf, ssim: own.ssim, repair }, { pictures: 256 });
    return { repair, vmaf: own.vmaf, status };
  };

  /** `scene` encoded with its pictures in `order` (each the scene's picture shown there). */
  const reordered = (scene, name, order) => {
    const raw = join(dir, `${name}.yuv`);
    const moved = join(dir, `${name}-moved.yuv`);
    assert.equal(ffmpeg("-i", scene, "-f", "rawvideo", "-pix_fmt", "yuv420p", "-y", raw).status, 0);
    const bytes = 160 * 90 * 1.5;
    const [from, to] = [openSync(raw, "r"), openSync(moved, "w")];
    const picture = Buffer.alloc(bytes);
    for (const index of order) {
      readSync(from, picture, 0, bytes, index * bytes);
      writeSync(to, picture);
    }
    closeSync(from);
    closeSync(to);
    const output = join(dir, `${name}.mp4`);
    const encodedMoved = ffmpeg("-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", "160x90", "-framerate", "24", "-i", moved, "-c:v", "libx264", "-crf", "8", "-pix_fmt", "yuv420p", "-y", output);
    assert.equal(encodedMoved.status, 0, encodedMoved.stderr);
    rmSync(raw);
    rmSync(moved);
    return output;
  };

  const inPlace = Array.from({ length: 256 }, (_, index) => index);
  /** A picture dropped and the next repeated `length` pictures on, every `every` pictures, as a rate conversion does. */
  const periodic = (every, length) => inPlace.map((index) => (index % every >= every / 2 && index % every < every / 2 + length ? Math.min(index + 1, 255) : index));

  const moving = () => {
    const scene = join(dir, "long-scene.mkv");
    if (!existsSync(scene)) assert.equal(ffmpeg("-f", "lavfi", "-i", "testsrc2=s=160x90:r=24,trim=end_frame=256", "-c:v", "ffv1", "-y", scene).status, 0);
    return scene;
  };

  test("an encode in place gains nothing from re-pairing, and its row stands", () => {
    const { repair, status } = repairIn(reordered(moving(), "long-aligned", inPlace), moving());
    assert.ok(repair.vmaf < VMAF_REPAIR_BOUND / 4 && repair.ssim < SSIM_REPAIR_BOUND / 4, JSON.stringify(repair));
    assert.equal(status, "ok");
  });

  for (const dropped of [64, 128, 192]) {
    test(`a picture dropped at ${String(dropped)} of 256 and the last repeated: re-pairing gains back what the pictures after it lost, which fails the row`, () => {
      const order = [...inPlace.filter((index) => index !== dropped), 255];
      const truth = repairIn(reordered(moving(), "long-aligned", inPlace), moving());
      const slipped = repairIn(reordered(moving(), `long-slipped-${String(dropped)}`, order), moving());
      assert.match(slipped.status, /^failed: pictures out of place: /);
      // Paired with their neighbours, the slipped pictures read what the encode in place reads.
      assert.ok(Math.abs(slipped.vmaf.mean + slipped.repair.vmaf - truth.vmaf.mean) < 1, `${JSON.stringify(slipped.repair)} on ${String(slipped.vmaf.mean)} against ${String(truth.vmaf.mean)} in place`);
    });
  }

  for (const [every, length] of [[24, 1], [24, 5]]) {
    test(`a ${String(length)}-picture slip every ${String(every)} pictures of a moving scene fails the row, however short each slip`, () => {
      const { repair, vmaf, status } = repairIn(reordered(moving(), `periodic-${String(length)}`, periodic(every, length)), moving());
      assert.ok(repair.vmaf > VMAF_REPAIR_BOUND, JSON.stringify(repair));
      assert.match(status, /^failed: pictures out of place: /);
      // The pictures out of place score low, however few they are.
      assert.ok(vmaf.min < 90, JSON.stringify(vmaf));
    });
  }

  test("on a scene as still as the static clip, a slip either fails the row or moves its VMAF by no more than the bound", () => {
    // The static clip's grass and sky at this size: SI 86 and TI 0.96 (`siti`); this texture
    // drifting slowly has SI 84 and TI 0.93.
    const scene = join(dir, "still-scene.mkv");
    const texture = "128+50*sin(X/2+T*0.55)*cos(Y/2-T*0.45)+32*sin((X+Y)/1.2)";
    assert.equal(ffmpeg("-f", "lavfi", "-i", `color=s=160x90:r=24:d=11,format=gray,geq=lum='${texture}',format=yuv420p,trim=end_frame=256`, "-c:v", "ffv1", "-y", scene).status, 0);
    const still = repairIn(reordered(scene, "still-aligned", inPlace), scene);
    assert.equal(still.status, "ok");
    for (const length of [1, 5]) {
      const { vmaf, status } = repairIn(reordered(scene, `still-periodic-${String(length)}`, periodic(24, length)), scene);
      if (status === "ok") assert.ok(Math.abs(vmaf.mean - still.vmaf.mean) <= VMAF_REPAIR_BOUND, `${String(vmaf.mean)} against ${String(still.vmaf.mean)} in place`);
      else assert.match(status, /^failed: pictures out of place: /);
    }
  });
});

describe("the re-pairing rule", () => {
  test("pairs a picture with the scene pictures up to two before it and two after, and averages the gain over the output", () => {
    const low = (count) => Array.from({ length: count }, () => 10);
    const passes = (changes) => ({ 0: [90, 90, 90, 90], 1: low(3), [-1]: low(3), 2: low(2), [-2]: low(2), ...changes });
    // Output picture 1 scores 95 against scene picture 0 (line 0 of the pass with the output one on).
    assert.equal(repairGain(passes({ 1: [95, 10, 10] })), 5 / 4);
    // Output picture 0 scores 92 against scene picture 1 (line 0 of the pass with the scene one on).
    assert.equal(repairGain(passes({ [-1]: [92, 10, 10] })), 2 / 4);
    // Output picture 3 scores 98 against scene picture 1, two before it (line 1 with the output two on).
    assert.equal(repairGain(passes({ 2: [10, 98] })), 8 / 4);
    // Output picture 1 scores 94 against scene picture 3, two after it (line 1 with the scene two on).
    assert.equal(repairGain(passes({ [-2]: [10, 94] })), 4 / 4);
    // Neighbours that score lower take nothing away.
    assert.equal(repairGain(passes({})), 0);
  });

  test("fails a row whose output holds another count of pictures, or whose passes compared another count, before its re-pairing", () => {
    const vmaf = { mean: 99, p5: 98, min: 97, frames: 96 };
    const ssim = { mean: 0.99, frames: 96 };
    const repair = { vmaf: 0.01, ssim: 0.00001 };
    const scores = { vmaf, vmafScene: vmaf, ssim, repair };
    assert.equal(scoredStatus({ frames: 96 }, scores, { pictures: 96 }), "ok");
    assert.equal(scoredStatus({ frames: 95 }, scores, { pictures: 96 }), "failed: the output holds 95 pictures of the scene's 96");
    assert.equal(scoredStatus({ frames: 96 }, { ...scores, vmaf: { ...vmaf, frames: 90 } }, { pictures: 96 }), "failed: VMAF compared 90 pictures of 96");
    assert.equal(scoredStatus({ frames: 96 }, { ...scores, vmafScene: { ...vmaf, frames: 90 } }, { pictures: 96 }), "failed: VMAF at the scene's size compared 90 pictures of 96");
    assert.equal(scoredStatus({ frames: 96 }, { ...scores, ssim: { ...ssim, frames: 90 } }, { pictures: 96 }), "failed: SSIM compared 90 pictures of 96");
    assert.equal(scoredStatus({ frames: 96 }, { ...scores, repair: { ...repair, short: { shift: -2, compared: 90, of: 94 } } }, { pictures: 96 }), "failed: the pass with the scene 2 on compared 90 pictures of 94");
    const lengths = (count) => Object.fromEntries(REPAIR_SHIFTS.map((shift) => [shift, Array.from({ length: count - Math.abs(shift) }, () => 99)]));
    assert.equal(repairOf({ vmaf: lengths(96), ssim: lengths(96) }).short, undefined);
    assert.deepEqual(repairOf({ vmaf: { ...lengths(96), 1: [99] }, ssim: lengths(96) }).short, { shift: 1, compared: 1, of: 95 });
    assert.equal(scoredStatus({ frames: 96 }, { ...scores, vmaf: undefined }, { pictures: 96 }), "failed: VMAF measured no frames");
  });

  test("fails a row that re-pairing would raise by more than either bound, and keeps one within both", () => {
    const vmaf = { mean: 99, p5: 98, min: 97, frames: 96 };
    const ssim = { mean: 0.99, frames: 96 };
    const status = (repair) => scoredStatus({ frames: 96 }, { vmaf, vmafScene: vmaf, ssim, repair }, { pictures: 96 });
    assert.equal(status({ vmaf: VMAF_REPAIR_BOUND, ssim: SSIM_REPAIR_BOUND }), "ok");
    assert.equal(
      status({ vmaf: 0.43, ssim: 0.00012 }),
      `failed: pictures out of place: paired with their neighbours they score 0.43 more VMAF at the scene's size and 0.0001 more SSIM (bounds ${VMAF_REPAIR_BOUND} and ${SSIM_REPAIR_BOUND})`,
    );
    assert.match(status({ vmaf: 0.01, ssim: SSIM_REPAIR_BOUND * 2 }), /^failed: pictures out of place: /);
  });
});
