// How the transcode benchmark cuts a scene from its source and scores an output against it: pure
// plans and ffmpeg argument lists, which the run hands to the image's ffmpeg over the demo library
// and its tests to a local ffmpeg over made clips.

/**
 * The video packets ffprobe lists as `pts_time,dts_time,flags`, in decode order. A decode time
 * ffprobe cannot give (Matroska's first packets) is undefined; a line with any other unreadable
 * field is refused.
 */
export const parseCutPackets = (text) =>
  String(text)
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const [pts, dts, flags] = line.trim().split(",");
      const packet = { pts: Number(pts), dts: dts === "N/A" ? undefined : Number(dts), key: flags?.includes("K") ?? false };
      if (!Number.isFinite(packet.pts) || (packet.dts !== undefined && !Number.isFinite(packet.dts)) || flags === undefined) {
        throw new Error(`ffprobe listed a packet the cut cannot read: ${line}`);
      }
      return packet;
    });

/** Half a millisecond: under any two pictures' distance, over a millisecond time base's rounding. */
const HALF_MILLISECOND = 0.0005;

/**
 * Where a stream copy of whole groups of pictures from the keyframe shown at `start`, for at least
 * `duration` seconds, begins and ends by decode time. ffmpeg's copy starts at the first keyframe
 * whose decode time is at or after its `-ss` (a keyframe two pictures of reordering in at 12 fps
 * decodes 0.167 s before it shows) and stops at the first packet whose decode time reaches its
 * `-to`. The copy holds every packet decoded from the first keyframe up to the first keyframe
 * shown at or after `start + duration`, and none after, so each picture in it has its references.
 * It shows the pictures from `start` up to `end`, the earliest picture decoded after it: the next
 * keyframe, or an open group's leading picture shown before it. Refused when those are not exactly
 * the pictures the source shows there: the first keyframe's own leading pictures need the group
 * before, and a picture decoded outside the copy and shown inside it would leave a hole.
 */
export const cutPlan = (packets, start, duration) => {
  const first = packets.find((packet) => packet.key && Math.abs(packet.pts - start) < HALF_MILLISECOND);
  if (first === undefined) throw new Error(`no keyframe shows at ${start} s`);
  if (first.dts === undefined) throw new Error(`the keyframe at ${start} s has no decode time`);
  const last = packets.find(
    (packet) => packet.key && packet.dts > first.dts && packet.pts >= start + duration - HALF_MILLISECOND,
  );
  if (last === undefined) throw new Error(`no keyframe shows at or after ${start + duration} s`);
  const inCopy = (packet) => packet.dts >= first.dts && packet.dts < last.dts;
  const kept = packets.filter(inCopy);
  const end = Math.min(...packets.filter((packet) => packet.dts >= last.dts).map((packet) => packet.pts));
  if (kept.some((packet) => packet.pts < first.pts - HALF_MILLISECOND)) {
    throw new Error(`the keyframe at ${start} s has leading pictures that need the group before`);
  }
  const shown = (packet) => packet.pts >= first.pts - HALF_MILLISECOND && packet.pts < end - HALF_MILLISECOND;
  if (packets.some((packet) => shown(packet) !== inCopy(packet))) {
    throw new Error(`the pictures shown from ${start} s to ${end} s are not the ones decoded there`);
  }
  return {
    from: first.dts - HALF_MILLISECOND,
    to: last.dts - HALF_MILLISECOND,
    start: first.pts,
    end,
    pictures: kept.length,
  };
};

/**
 * The ffmpeg arguments of `plan`'s copy of `input`'s first video stream into `output`. The copy
 * reads to the cut rather than seeking to it (a Matroska seek lands on the cue before), on the
 * file's own clock (`-copyts`; else `-ss` and `-to` count from the file's start time), and starts
 * the clip's times at zero.
 */
export const cutArgs = (input, plan, output) => [
  "-nostdin",
  "-v",
  "error",
  "-copyts",
  "-i",
  input,
  "-ss",
  plan.from.toFixed(6),
  "-to",
  plan.to.toFixed(6),
  "-map",
  "0:v:0",
  "-c",
  "copy",
  "-map_metadata",
  "-1",
  "-map_chapters",
  "-1",
  "-avoid_negative_ts",
  "make_zero",
  "-y",
  output,
];

/**
 * The ffmpeg arguments that hash each decoded picture of `input` (`framemd5`), every one passed
 * through as decoded. With `start`, the `count` pictures shown from that time of the file's own
 * clock, as ffprobe lists them: decoded from a keyframe 10 s or more before it (`-seek_timestamp`,
 * so the seek is not offset by the file's start time) on the file's own times (`-copyts`), and
 * picked by time.
 */
export const pictureHashArgs = (input, start, count) => [
  "-nostdin",
  "-v",
  "error",
  ...(start === undefined
    ? []
    : ["-seek_timestamp", "1", "-noaccurate_seek", "-ss", Math.max(0, start - 10).toFixed(6), "-copyts"]),
  "-i",
  input,
  "-map",
  "0:v:0",
  ...(start === undefined ? [] : ["-vf", `select=gte(t\\,${(start - HALF_MILLISECOND).toFixed(6)})`]),
  "-fps_mode",
  "passthrough",
  ...(count === undefined ? [] : ["-frames:v", String(count)]),
  "-f",
  "framemd5",
  "-",
];

/** The hash of each picture in `framemd5` output, in order. */
export const parseHashes = (text) =>
  String(text)
    .split("\n")
    .filter((line) => line.trim() !== "" && !line.startsWith("#"))
    .map((line) => line.split(",").at(-1)?.trim() ?? "");

/**
 * Whether a clip's pictures are its source's, one for one: the same count, each hash equal. Returns
 * the first picture that differs, or none.
 */
export const firstDifference = (clip, source) => {
  const length = Math.max(clip.length, source.length);
  for (let index = 0; index < length; index += 1) {
    if (clip[index] !== source[index]) return { index, clip: clip[index], source: source[index] };
  }
  return undefined;
};

/** `value` written as one filter option value: quoted, with its own quotes kept. */
export const filterValue = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

/**
 * Restamps pictures by their place on one time base: picture N at N / `rate` s, in microseconds.
 * Two inputs on different time bases restamped on their own each round N / rate to their own ticks,
 * and libvmaf and ssim, which pair by time, then pair some pictures with their neighbour; on one
 * time base both get the same stamp.
 */
export const restamp = (rate) => `settb=1/1000000,setpts=round(N*1000000/${rate})`;

/**
 * The scorer's graph: the output (input 0) and the scene (input 1), the scene scaled to the
 * output's size (bicubic), tone-mapped as the CPU path maps HDR for an HDR scene, both as 8-bit
 * 4:2:0 and restamped by place; libvmaf (`vmaf_v0.6.1`) and ssim on the same pairs, each writing
 * its log (none where its log is not named). With `sceneSize`, both are compared at the scene's own
 * size instead, the output scaled up to it (bicubic), as a screen the scene's size shows it. `shift`
 * drops that many pictures from the start of the output (positive) or the scene (negative), as
 * re-pairing (`repairOf`) compares neighbours. libvmaf runs on one thread: libvmaf 3.0.0 with four
 * aborted 20 of 3,100 runs on corrupted memory (`double free or corruption`, one SIGSEGV), at
 * every size from 160x90 to 852x480, and none of 1,900 with one.
 *
 * `vmaf_v0.6.1` is VMAF's default model, trained for a 1080p screen viewed at three picture
 * heights; its `neg` variant discounts sharpening, and no chain here sharpens. At the output's size
 * it reaches its ceiling on the fast scene, which the scene's size does not: CPU H.264 at 480 lines
 * scores 99.97 and 99.95 at 1260 and 1013 kb/s there, and 99.4 and 97.0 at the scene's size (85.4
 * at 616 kb/s; SSIM 0.977, 0.972, and 0.957). Against the HDR scene's Hable reference,
 * libplacebo's brighter BT.2390 scores 100.00 with SSIM 0.979: the model takes added contrast for
 * quality.
 */
export const scoreGraph = ({ width, height, hdr, rate, vmafLog, ssimLog, shift = 0, frames, sceneSize }) => {
  const size = sceneSize ?? { width, height };
  const drop = (count) => (count > 0 ? `trim=start_frame=${count},` : "");
  const limit = frames === undefined ? "" : `trim=end_frame=${frames},`;
  const reference = [
    `scale=${size.width}:${size.height}:flags=bicubic`,
    ...(hdr
      ? ["zscale=t=linear:npl=100", "format=gbrpf32le", "zscale=p=bt709", "tonemap=tonemap=hable:desat=0", "zscale=t=bt709:m=bt709:r=tv"]
      : []),
    "format=yuv420p",
  ].join(",");
  const upscale = sceneSize === undefined ? "" : `scale=${size.width}:${size.height}:flags=bicubic,`;
  const output = `[0:v]${upscale}format=yuv420p,${drop(shift)}${restamp(rate)},${limit}split[d1][d2]`;
  const scene = `[1:v]${reference},${drop(-shift)}${restamp(rate)},${limit}split[r1][r2]`;
  return [
    output,
    scene,
    vmafLog === undefined
      ? "[d1]nullsink"
      : `[d1][r1]libvmaf=model=version=vmaf_v0.6.1:n_threads=1:log_fmt=json:log_path=${filterValue(vmafLog)}[v]`,
    ...(vmafLog === undefined ? ["[r1]nullsink"] : []),
    ssimLog === undefined ? "[d2][r2]ssim[s]" : `[d2][r2]ssim=stats_file=${filterValue(ssimLog)}[s]`,
  ].join(";");
};

/**
 * The passes re-pairing reads, by `shift` (`scoreGraph`): in place, then the output (positive) or
 * the scene (negative) one and two pictures on.
 */
export const REPAIR_SHIFTS = [0, 1, -1, 2, -2];

/**
 * How far a quality figure's mean would rise if each of an output's pictures were paired with
 * whichever scores best of its own scene picture and the scene pictures up to two either side, from
 * the figure of each picture in each pass of `byShift` (keyed by `REPAIR_SHIFTS`): shift 0 in place;
 * a positive shift s drops the output's first s pictures, so its line k sets output picture k + s
 * against scene picture k; a negative shift drops the scene's first, so its line k sets output
 * picture k against scene picture k - shift. A picture dropped and another repeated gains back what
 * every picture between the two lost, and two dropped together what theirs lost; an output in place
 * gains only what the best of five scores lends it where neighbouring pictures are alike.
 */
export const repairGain = (byShift) => {
  const own = byShift[0];
  const paired = (shift, index) => (shift > 0 ? byShift[shift][index - shift] : byShift[shift][index]);
  const gains = own.map((value, index) => Math.max(value, ...REPAIR_SHIFTS.slice(1).map((shift) => paired(shift, index) ?? value)) - value);
  return gains.reduce((sum, gain) => sum + gain, 0) / own.length;
};

/**
 * The most re-pairing may raise VMAF at the scene's size (`repairGain` of its mean) while a row's
 * figures stand, which bounds what a picture out of place can have moved them. An encode in place
 * gains up to 0.21 from the best of five scores, on the static scene at 300 kb/s at 480 lines with
 * x264 and x265 (where neighbouring pictures are alike and a starved encoder's skipped blocks carry
 * the picture before), 0.04 at the service's own rates, and 0.02 on the moving scenes down to
 * 300 kb/s. A slip within two pictures gains back what it cost: of the 392 slipped encodes the
 * benchmark's checks built on the four SDR scenes (x264, x265, and SVT-AV1 at 480 lines, at the
 * service's rates and at 300 kb/s), this bound fails 229, and each of the 163 it passes reads
 * within 0.25 of its pictures scored against the scene pictures its encoder was given. A slip of
 * three or more pictures at once is read only in part. The bound holds the means: a 5th
 * percentile, 13 of 256 pictures, moves more for the same pictures (up to 1.8 at the scene's size
 * in a row that passes at 300 kb/s).
 */
export const VMAF_REPAIR_BOUND = 0.25;

/**
 * The SSIM (at the scene's size) that matches `VMAF_REPAIR_BOUND`: a slip of 0.25 VMAF on the
 * moving scenes costs 0.0004 to 0.001 SSIM; an encode in place gains up to 0.0004 (the grain
 * scene with x264 at 300 kb/s).
 */
export const SSIM_REPAIR_BOUND = 0.001;

/**
 * What re-pairing gains a row, from the figures of each picture at the scene's size in each pass of
 * `REPAIR_SHIFTS` (`vmaf` and `ssim`, each keyed by shift): VMAF's and SSIM's `repairGain`, and the
 * first pass that compared fewer pictures than the output holds less its shift (`short`), if any.
 */
export const repairOf = ({ vmaf, ssim }) => {
  const expected = (shift) => vmaf[0].length - Math.abs(shift);
  const shift = REPAIR_SHIFTS.slice(1).find((each) => vmaf[each].length !== expected(each) || ssim[each].length !== expected(each));
  return {
    vmaf: repairGain(vmaf),
    ssim: repairGain(ssim),
    short: shift === undefined ? undefined : { shift, compared: Math.min(vmaf[shift].length, ssim[shift].length), of: expected(shift) },
  };
};

/**
 * The status a scored row takes: `ok`, unless VMAF or SSIM measured nothing, the output holds
 * another count of pictures than the scene (`frames` of the clip's `pictures`), a pass compared
 * another count, or re-pairing its pictures with their neighbours (`repairOf`) would raise VMAF
 * at the scene's size or SSIM by more than their bounds: then a picture out of place, not the
 * encode, set the figure the row would print.
 */
export const scoredStatus = ({ frames }, { vmaf, vmafScene, ssim, repair }, { pictures }) => {
  if (vmaf === undefined || vmafScene === undefined) return "failed: VMAF measured no frames";
  if (ssim === undefined || repair === undefined) return "failed: SSIM measured no frames";
  if (frames !== pictures) return `failed: the output holds ${frames} pictures of the scene's ${pictures}`;
  if (vmaf.frames !== frames) return `failed: VMAF compared ${vmaf.frames} pictures of ${frames}`;
  if (vmafScene.frames !== frames) return `failed: VMAF at the scene's size compared ${vmafScene.frames} pictures of ${frames}`;
  if (ssim.frames !== frames) return `failed: SSIM compared ${ssim.frames} pictures of ${frames}`;
  if (repair.short !== undefined) {
    const { shift, compared, of } = repair.short;
    return `failed: the pass with the ${shift > 0 ? "output" : "scene"} ${Math.abs(shift)} on compared ${compared} pictures of ${of}`;
  }
  if (repair.vmaf > VMAF_REPAIR_BOUND || repair.ssim > SSIM_REPAIR_BOUND) {
    return `failed: pictures out of place: paired with their neighbours they score ${repair.vmaf.toFixed(2)} more VMAF at the scene's size and ${repair.ssim.toFixed(4)} more SSIM (bounds ${VMAF_REPAIR_BOUND} and ${SSIM_REPAIR_BOUND})`;
  }
  return "ok";
};
