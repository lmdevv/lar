import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

import {
  cutArgs,
  cutPlan,
  firstDifference,
  displacedPictures,
  longestRun,
  pairedInPlace,
  parseCutPackets,
  parseHashes,
  pictureHashArgs,
  scoreGraph,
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

  // A scene as long as the benchmark's (256 pictures at 24 fps, 10.667 s) whose every picture
  // differs from the next, encoded in place and with one picture dropped at a quarter, half and
  // three quarters of the way and the last repeated: every picture after the drop is displaced.
  const displacedIn = (output, scene) => {
    const values = (shift) => {
      const log = join(dir, `ssim-${shift}.txt`);
      const graph = scoreGraph({ width: 160, height: 90, hdr: false, rate: 24, ssimLog: log, shift, frames: shift === 0 ? undefined : 255 });
      const result = ffmpeg("-i", output, "-i", scene, "-filter_complex", graph, "-map", "[s]", "-f", "null", "-");
      assert.equal(result.status, 0, result.stderr);
      return parseSsim(readFileSync(log, "utf8")).values;
    };
    return displacedPictures({ at: values(0), sceneBefore: values(1), sceneAfter: values(-1) });
  };

  test("an encode in place has no picture a neighbour beats, and passes the pairing", () => {
    const scene = join(dir, "long-scene.mkv");
    assert.equal(ffmpeg("-f", "lavfi", "-i", "testsrc2=s=160x90:r=24,trim=end_frame=256", "-c:v", "ffv1", "-y", scene).status, 0);
    const aligned = encoded(scene, "long-aligned.mp4", []);
    assert.deepEqual(displacedIn(aligned, scene), []);
    assert.equal(pairedInPlace(longestRun([]), 256), true);
  });

  for (const dropped of [64, 128, 192]) {
    test(`a picture dropped at ${String(dropped)} of 256 and the last repeated displaces every picture after it, which fails the pairing`, () => {
      const scene = join(dir, "long-scene.mkv");
      if (!existsSync(scene)) assert.equal(ffmpeg("-f", "lavfi", "-i", "testsrc2=s=160x90:r=24,trim=end_frame=256", "-c:v", "ffv1", "-y", scene).status, 0);
      const slipped = join(dir, `long-slipped-${String(dropped)}.mp4`);
      const graph = `select='not(eq(n,${String(dropped)}))',setpts=N/(24*TB),tpad=stop=1:stop_mode=clone`;
      assert.equal(ffmpeg("-i", scene, "-vf", graph, "-c:v", "libx264", "-crf", "8", "-pix_fmt", "yuv420p", "-y", slipped).status, 0);
      const displaced = displacedIn(slipped, scene);
      // The pictures from the drop to the last, which repeats the one before it, less the last: one run.
      assert.ok(Math.abs(displaced.length - (256 - dropped - 1)) <= 1, `${String(displaced.length)} displaced`);
      assert.equal(longestRun(displaced), displaced.length);
      assert.equal(pairedInPlace(longestRun(displaced), 256), false);
    });
  }

  test("pictures a neighbour beats here and there pair in place, however many; more in a row than the allowance do not", () => {
    // x265 on the still scene at 480 lines: 11 of 256 displaced, none beside another.
    const scattered = [25, 53, 69, 93, 105, 149, 153, 161, 165, 209, 233];
    assert.equal(longestRun(scattered), 1);
    assert.equal(pairedInPlace(longestRun(scattered), 256), true);
    assert.equal(longestRun([3, 10, 11, 12, 13, 14, 20]), 5);
    assert.equal(pairedInPlace(5, 256), true);
    assert.equal(pairedInPlace(longestRun([3, 10, 11, 12, 13, 14, 15, 20]), 256), false);
  });
});
