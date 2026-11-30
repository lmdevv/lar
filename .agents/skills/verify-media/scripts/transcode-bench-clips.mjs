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
 * drops that many pictures from the start of the output (positive) or the scene (negative), as the
 * pairing check compares neighbours.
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
      : `[d1][r1]libvmaf=model=version=vmaf_v0.6.1:n_threads=4:log_fmt=json:log_path=${filterValue(vmafLog)}[v]`,
    ...(vmafLog === undefined ? ["[r1]nullsink"] : []),
    ssimLog === undefined ? "[d2][r2]ssim[s]" : `[d2][r2]ssim=stats_file=${filterValue(ssimLog)}[s]`,
  ].join(";");
};

/**
 * How far the better of its neighbouring scene pictures beats each of an output's pictures on SSIM
 * (positive where a neighbour scores higher than the picture's own), from the SSIM of each
 * picture: `at` in place; `sceneBefore` from the pass that drops the output's first picture (its
 * line k sets output picture k + 1 against scene picture k); `sceneAfter` from the pass that drops
 * the scene's first (its line k sets output picture k against scene picture k + 1). A picture
 * dropped and another repeated displaces every picture between the two.
 */
export const neighbourMargins = ({ at, sceneBefore, sceneAfter }) =>
  at.map((own, index) => Math.max(sceneBefore[index - 1] ?? -1, sceneAfter[index] ?? -1) - own);

/**
 * The SSIM by which a neighbour may beat a picture in place: on the still scene, where neighbouring
 * pictures are alike, x264, x265 and SVT-AV1 at 480 lines lose single pictures to a neighbour by up
 * to 0.0016; on the moving scenes none is beaten at all, and every slip there, down to one picture
 * slipped or two swapped, beats a picture by 0.014 or more.
 */
export const NOISE_MARGIN = 0.002;

/**
 * The share of an output's pictures a neighbour may beat at all while it pairs in place: the still
 * scene's noise beats up to 11 of 256 (4.3 %), and slips repeated there beat 11 to 61.
 */
export const DISPLACED_SHARE = 0.05;

/**
 * How an output's pictures pair with the scene's (`neighbourMargins`): how many a neighbour beats
 * (`displaced`), how many by more than noise (`strayed`), and by how much at most (`widest`).
 */
export const pairingOf = (ssims) => {
  const margins = neighbourMargins(ssims);
  return {
    displaced: margins.filter((margin) => margin > 0).length,
    strayed: margins.filter((margin) => margin > NOISE_MARGIN).length,
    widest: Math.max(0, ...margins),
  };
};

/**
 * Whether an output of `pictures` with `pairing` is paired in place: no picture beaten by more
 * than noise, and no more than `DISPLACED_SHARE` of them beaten at all.
 */
export const pairedInPlace = ({ displaced, strayed }, pictures) => strayed === 0 && displaced <= DISPLACED_SHARE * pictures;

/**
 * The status a scored row takes: `ok`, unless VMAF or SSIM measured nothing, the output holds
 * another count of pictures than the scene (`frames` of the clip's `pictures`), a pass compared
 * another count, or its pictures do not pair in place (`pairedInPlace`).
 */
export const scoredStatus = ({ frames }, { vmaf, ssim, pairing }, { pictures }) => {
  if (vmaf === undefined) return "failed: VMAF measured no frames";
  if (ssim === undefined || pairing === undefined) return "failed: SSIM measured no frames";
  if (frames !== pictures) return `failed: the output holds ${frames} pictures of the scene's ${pictures}`;
  if (vmaf.frames !== frames) return `failed: VMAF compared ${vmaf.frames} pictures of ${frames}`;
  if (ssim.frames !== frames) return `failed: SSIM compared ${ssim.frames} pictures of ${frames}`;
  if (!pairedInPlace(pairing, frames)) {
    return `failed: pictures met a neighbour: ${pairing.strayed} beaten by more than noise (by up to ${pairing.widest.toFixed(3)} SSIM), ${pairing.displaced} of ${frames} beaten at all`;
  }
  return "ok";
};
