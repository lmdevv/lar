// The transcode benchmark's table and arithmetic: which scenes, sizes, paths, codecs, and ffmpeg
// builds it measures, and how it reads what one encode did (CPU and GPU time, the bytes of each
// planned segment, keyframes, VMAF and SSIM) into one result row, a table, and a comparison of two
// runs. `transcode-bench-run.mjs` runs the encodes; this file has no side effects.

/**
 * The stretches every encode reads, cut from the demo library by stream copy, so the encoders see
 * the source's own codec and the GPU paths decode it on the device. Each runs from a keyframe to
 * the keyframe nearest 12 s on (`duration`, 10.7 to 12.4 s), whole groups of pictures a copy holds
 * every picture of (`transcode-bench-clips.mjs`). A session starting at a clip's first frame plans
 * segments of 1, 1, 2, 2, 2 s and the rest, as the media service plans any start: the table
 * measures a session's start, with six keyframes in 12 s where steady playback's 4 s segments have
 * three. They were chosen by ITU-T P.910's spatial (SI) and temporal (TI) information, measured per
 * frame at half size over each title (`transcode-bench-scenes.mjs`; `why` gives each stretch's
 * mean SI and TI over its span, and its frames at a scene cut): the corners of that plane, where
 * rate control fails differently, plus the two sources that are not clean animation. Each corner's
 * stretch is one of the two windows `rank` lists first for it, picked by hand: `fast` its first,
 * the other three their second (`grain`'s holds one cut frame, where `rank` asks for none).
 */
export const SCENES = [
  {
    id: "static",
    file: "Movies/Cosmos Laundromat - First Cycle (2015)/Cosmos Laundromat - First Cycle (2015).mp4",
    start: 74.666667,
    duration: 10.666666,
    height: 804,
    hdr: false,
    why: "a still landscape of grass and sky: SI 50.1, TI 1.9, no cut frame over its span; its 12 s window's TI is below every title's 10th percentile (4.5 to 6.8)",
  },
  {
    id: "detailed",
    file: "Movies/Cosmos Laundromat - First Cycle (2015)/Cosmos Laundromat - First Cycle (2015).mp4",
    start: 570.666667,
    duration: 10.666666,
    height: 804,
    hdr: false,
    why: "rows of washing machines in a slow move: SI 108.3, TI 20.8, no cut frame over its span; its 12 s window has the second highest SI of any in the films' running time, after the one at 572 s, which overlaps it",
  },
  {
    id: "fast",
    file: "Movies/Tears of Steel (2012)/Tears of Steel (2012).mov",
    start: 272.083333,
    duration: 12,
    height: 800,
    hdr: false,
    why: "live action, a fast camera move along a canal: SI 72.8, TI 42.6, no cut frame over its span; the highest TI of any 12 s window without a cut, above every title's 90th percentile (35.3 to 36.7)",
  },
  {
    id: "grain",
    file: "Shows/Pioneer One (2010)/Season 01/Pioneer One (2010) - S01E01 - Earthfall.mp4",
    start: 612.737604,
    duration: 12.012021,
    height: 720,
    hdr: false,
    why: "live action shot on video, a man walking over grass and paving, its camera noise in every frame: SI 82.0, TI 11.0, 1 cut frame over its span; 1280x720 at 23.976",
  },
  {
    id: "hdr",
    file: "Movies/[movies] Feature Test (2010)/[movies] Feature Test (2010) {edition-HDR10 HEVC}.mkv",
    start: 250.875,
    duration: 12.375,
    height: 818,
    hdr: true,
    why: "HDR10 HEVC 10-bit, Sintel's market (the Feature Test is Sintel's first 300 s): SI 71.2, TI 33.1, no cut frame over its span in its SDR version",
  },
];

/**
 * The output heights measured: each caps the source's 818 lines or less, as a viewer's cap does.
 * No scene is taller than 818 lines, so the 1440 and 2160-line caps go unmeasured; Sol Levante, the
 * library's 2160-line HDR10 title, is in none.
 */
export const SIZES = [480, 720, 1080];

/** The paths, as `HARDWARE_ACCELERATION` names them in the service (`none` for the CPU). */
export const PATHS = { cpu: "none", qsv: "qsv", vaapi: "vaapi" };

/** The codecs the service encodes to. */
export const CODECS = ["h264", "hevc", "av1"];

/**
 * The ffmpeg builds measured: the image's Debian 7.1, run from its exported root filesystem, and
 * NixOS's ffmpeg-full 9, the one the NixOS module ships.
 */
export const BUILDS = ["7.1", "9"];

const aac = { codec: "aac", maxChannels: 2 };

/**
 * A client that plays only `codec`, 8-bit SDR, up to 1920x1080, through HLS: the target ladder
 * then holds that one codec and lets the CPU encode it, so each path encodes each codec.
 */
export const profileFor = (codec) => ({
  containers: ["mp4"],
  videoCodecs: [{ codec, ...(codec === "h264" ? {} : { profiles: ["Main"] }), maxBitDepth: 8 }],
  audioCodecs: [aac],
  maxWidth: 1920,
  maxHeight: 1080,
  hls: true,
  mse: true,
});

/** One encode the benchmark runs. */
export const caseId = ({ build, path, codec, size, scene }) => `${build}-${path}-${codec}-${size}-${scene}`;

/**
 * Whether `size` caps `scene` to a picture no smaller size in `sizes` already gives: a scene no
 * taller than a smaller cap comes out the same under both, so only the smaller one runs.
 */
const repeats = (scene, size, sizes) => sizes.some((other) => other < size && scene.height <= other);

/**
 * Every encode for the chosen builds, paths, codecs, sizes, and scenes (by id, from `table`), in
 * the order they run, without a size that repeats a smaller one's output for a scene.
 */
export const casesOf = ({ builds, paths, codecs, sizes, scenes }, table = SCENES) =>
  builds.flatMap((build) =>
    paths.flatMap((path) =>
      codecs.flatMap((codec) =>
        sizes.flatMap((size) =>
          scenes
            .filter((id) => !repeats(table.find((scene) => scene.id === id), size, sizes))
            .map((scene) => ({ build, path, codec, size, scene })),
        ),
      ),
    ),
  );

/**
 * A comma-separated choice from `allowed`, all of them when absent; throws naming any value that
 * is not one.
 */
export const pick = (text, allowed, what) => {
  if (text === undefined || text === "") return [...allowed];
  const chosen = text.split(",").map((value) => value.trim()).filter((value) => value !== "");
  const unknown = chosen.filter((value) => !allowed.map(String).includes(value));
  if (unknown.length > 0) throw new Error(`unknown ${what}: ${unknown.join(", ")} (one of ${allowed.join(", ")})`);
  return allowed.filter((value) => chosen.includes(String(value)));
};

/**
 * Whether a row of `chain` is `path`'s: its encode runs there. A stage's id names its domain after
 * its operation (`decode.qsv`, `encode.cpu.h264`, `tonemap.vaapi.placebo`; a move between two,
 * `move.cpu>qsv`). A chain the planner chooses for the path with stages elsewhere (a CPU decode,
 * libplacebo between two moves for HDR) is the path's row, its chain saying where each stage ran;
 * a GPU path whose capabilities the build cannot prove plans its encode on the CPU, as the service
 * does, and that is another encoder's numbers.
 */
export const encodesOnPath = (chain, path) =>
  String(chain)
    .split(" ")
    .some((stage) => stage.startsWith("encode.") && stage.split(".")[1] === path);

/**
 * A positive whole number from a flag's text; throws naming the flag otherwise.
 */
export const positiveInteger = (text, name) => {
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1) throw new Error(`--${name} takes a whole number of 1 or more, not ${JSON.stringify(text)}`);
  return value;
};

/** The middle of `values` (the mean of the two middle ones for an even count); NaN when none. */
export const median = (values) => {
  const sorted = values.filter(Number.isFinite).toSorted((left, right) => left - right);
  if (sorted.length === 0) return Number.NaN;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

// ------------------------------------------------------------------------------- CPU and GPU time

/**
 * The encode's own time from ffmpeg's `-benchmark` line (`bench: utime=…s stime=…s rtime=…s`):
 * user and system CPU seconds and wall seconds from the start of transcoding to its end, after the
 * program loaded, read its options, opened its input, and set up its devices, so the start-up of
 * one build or another, and a sandbox's, stays out. Undefined when the text holds no such line.
 */
export const parseBenchmark = (text) => {
  const match = [...String(text).matchAll(/^bench: utime=([\d.]+)s stime=([\d.]+)s rtime=([\d.]+)s$/gm)].at(-1);
  return match === undefined ? undefined : { user: Number(match[1]), system: Number(match[2]), real: Number(match[3]) };
};

/**
 * One reading of a process's DRM file descriptors: the text of each `/proc/<pid>/fdinfo/<fd>`.
 * Returns each GPU client's busy nanoseconds by engine, keyed by its client id, since two
 * descriptors of one client report the same counters. The i915 driver counts nanoseconds per
 * engine; xe counts GPU clock cycles per engine class, which need the clock's own count to become
 * time: such a client is marked `cycles` and its engines are left out.
 */
export const readFdinfo = (texts) => {
  const clients = new Map();
  for (const text of texts) {
    const id = /^drm-client-id:\s*(\d+)/m.exec(text)?.[1];
    if (id === undefined) continue;
    const client = clients.get(id) ?? { engines: {}, cycles: false };
    for (const [, key, value] of String(text).matchAll(/^drm-([a-z-]+):\s*(\d+)/gm)) {
      if (/^(total-)?cycles-/.test(key)) client.cycles = true;
      const engine = /^engine-([a-z-]+)$/.exec(key)?.[1];
      if (engine === undefined || engine.startsWith("capacity")) continue;
      client.engines[engine] = Math.max(client.engines[engine] ?? 0, Number(value));
    }
    clients.set(id, client);
  }
  return clients;
};

/**
 * The engine time a run used, from its readings in order: each client's last counters (they only
 * grow), summed over clients, in nanoseconds; clients that closed before the last reading keep
 * their last counters. Undefined when no reading found a GPU client, `{ cycles: true }` when a
 * client counted cycles: neither is a time, and neither may read as zero.
 */
export const engineTotals = (readings) => {
  const last = new Map();
  for (const reading of readings) for (const [id, client] of reading) last.set(id, client);
  if (last.size === 0) return undefined;
  if ([...last.values()].some((client) => client.cycles)) return { cycles: true };
  const totals = {};
  for (const { engines } of last.values()) {
    for (const [engine, value] of Object.entries(engines)) totals[engine] = (totals[engine] ?? 0) + value;
  }
  return { nanoseconds: totals };
};

// ------------------------------------------------------------------------------------- the bytes

/**
 * ffprobe's video packets as `pts_time,size,flags` lines (`-show_entries packet=pts_time,size,flags
 * -of csv=p=0`), as `{ time, size, key }`, in presentation order.
 */
export const parsePackets = (text) =>
  String(text)
    .split("\n")
    .map((line) => line.trim().split(","))
    .filter((fields) => fields.length >= 3 && fields[0] !== "N/A" && fields[0] !== "")
    .map(([time, size, flags]) => ({ time: Number(time), size: Number(size), key: flags.includes("K") }))
    .toSorted((left, right) => left.time - right.time);

/**
 * The bytes in each planned segment `[starts[i], starts[i + 1] ?? end)`, by each packet's
 * presentation time, and their rate. A packet within `tolerance` seconds before a start (timestamp
 * rounding) belongs to that segment.
 */
export const segmentBytes = (packets, starts, end, tolerance = 0.001) =>
  starts.map((start, index) => {
    const until = starts[index + 1] ?? end;
    const bytes = packets
      .filter((packet) => packet.time >= start - tolerance && (index + 1 === starts.length || packet.time < until - tolerance))
      .reduce((sum, packet) => sum + packet.size, 0);
    return { start, end: until, bytes, bitsPerSecond: (bytes * 8) / (until - start) };
  });

/**
 * Where the keyframes land against the planned segment starts: `keyed`, the starts with a key
 * packet within half a frame; `late`, those whose first key packet after them comes within one
 * frame and a half, the frame after; `missing`, the starts with neither; `extra`, the key packets
 * near no start (a keyframe on a run's second frame, or one the encoder placed itself). The
 * service starts each segment it serves at the first keyframe in it, so a late keyframe moves a
 * segment's first picture by a frame, and a missing one leaves the segment empty. The service
 * forces each planned start written to six decimals, so on a clip ffmpeg 9 cuts, whose first
 * picture is at 0.041667 s (a multiple of 1/24 s, no whole microsecond), a start is forced a third
 * of a microsecond after its frame and keys a frame late, as for any such source; the image's 7.1
 * cuts the same pictures to start at 0.041000 s, under the frame's slot, and they key on time.
 */
export const keyframesAt = (packets, starts, frameDuration) => {
  const keys = packets.filter((packet) => packet.key).map((packet) => packet.time);
  const exact = (start) => keys.some((time) => Math.abs(time - start) <= frameDuration / 2);
  const late = (start) => keys.some((time) => time > start && time - start <= frameDuration * 1.5);
  const firstOf = (start) =>
    keys.find((time) => Math.abs(time - start) <= frameDuration / 2) ??
    keys.find((time) => time > start && time - start <= frameDuration * 1.5);
  const opening = new Set(starts.map(firstOf).filter((time) => time !== undefined));
  return {
    planned: starts.length,
    keyed: starts.filter(exact).length,
    late: starts.filter((start) => !exact(start) && late(start)).length,
    missing: starts.filter((start) => !exact(start) && !late(start)),
    extra: keys.filter((time) => !opening.has(time)).length,
  };
};

/**
 * The keyframes as a cell: `6/6`, `1+5 late/6` when some land a frame after their start, and
 * ` +1 extra` after either when a key packet opens no planned segment.
 */
const keysCell = ({ planned, keyed, late, extra = 0 }) =>
  `${late === 0 ? `${keyed}/${planned}` : `${keyed}+${late} late/${planned}`}${extra === 0 ? "" : ` +${extra} extra`}`;

// ----------------------------------------------------------------------------------------- quality

/** The `p`th percentile (0 to 100) of `values`, by the nearest rank; NaN when empty. */
export const percentile = (values, p) => {
  if (values.length === 0) return Number.NaN;
  const sorted = values.toSorted((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
};

/**
 * libvmaf's JSON log (`log_fmt=json`): the per-frame VMAF's mean, its 5th percentile (the worst
 * stretch a viewer notices), its minimum, the frame count, and each frame's VMAF in order
 * (`values`). Undefined when the log has no frames, which a reader must take as not measured.
 */
export const parseVmaf = (json) => {
  const frames = (JSON.parse(String(json)).frames ?? []).map((frame) => frame.metrics?.vmaf).filter(Number.isFinite);
  if (frames.length === 0) return undefined;
  return {
    mean: frames.reduce((sum, value) => sum + value, 0) / frames.length,
    p5: percentile(frames, 5),
    min: Math.min(...frames),
    frames: frames.length,
    values: frames,
  };
};

/**
 * The `All` SSIM of each frame in ffmpeg's `ssim` stats file, in order, their mean, and the frame
 * count. Undefined when it holds no frames.
 */
export const parseSsim = (text) => {
  const values = [...String(text).matchAll(/\bAll:([\d.]+)/g)].map((match) => Number(match[1]));
  if (values.length === 0) return undefined;
  return { mean: values.reduce((sum, value) => sum + value, 0) / values.length, frames: values.length, values };
};

// ------------------------------------------------------------------------------------- the table

/**
 * The columns of a result row, in the order the TSV holds them. `seconds` is the clip's span
 * (its pictures' first time to the next group's), which every per-second figure divides by.
 * `fps` is the pictures over the encode's own wall time (`parseBenchmark`); `steady_fps` the
 * pictures after the first segment over the time from the first fragment to the end, which a
 * build's start-up cannot reach; `first_s` the time from starting the program to its first
 * fragment, start-up included, as a viewer waits it. `cpu_s` and the `gpu_*_s` columns are seconds
 * of CPU or engine time per second of video. `same_bytes` says whether repeated runs wrote the
 * same bytes (empty for one run).
 */
export const COLUMNS = [
  "build",
  "path",
  "codec",
  "size",
  "scene",
  "status",
  "chain",
  "mode",
  "output",
  "cap_kbps",
  "seconds",
  "frames",
  "vmaf",
  "vmaf_p5",
  "vmaf_scene",
  "ssim",
  "repaired",
  "avg_kbps",
  "peak_kbps",
  "peak_cap",
  "keys",
  "first_s",
  "fps",
  "steady_fps",
  "cpu_s",
  "gpu_video_s",
  "gpu_enhance_s",
  "gpu_render_s",
  "same_bytes",
  "bytes_sha",
];

/** The columns a row measures; an `ok` row with any of them empty failed to measure it. */
const MEASURES = [
  "seconds",
  "frames",
  "vmaf",
  "vmaf_p5",
  "vmaf_scene",
  "ssim",
  "repaired",
  "avg_kbps",
  "peak_kbps",
  "peak_cap",
  "keys",
  "first_s",
  "fps",
  "steady_fps",
  "cpu_s",
  "gpu_video_s",
  "gpu_enhance_s",
  "gpu_render_s",
  "same_bytes",
  "bytes_sha",
];

const fixed = (value, digits) => (Number.isFinite(value) ? value.toFixed(digits) : "");

/**
 * One result row from a planned case and what its run and scoring measured. `measured` holds the
 * status, the clip's `duration`, the encode's own `encodeSeconds` and `cpu` ({ user, system }), the
 * `firstFragmentSeconds`, the `steadyFps`, `engines` (`engineTotals`), `frames`, `segments`,
 * `keys`, `vmaf`, `vmafScene` (at the scene's size), `ssim`, `repair` (what pairing each picture
 * with its best neighbour gains, `repairOf`; the row prints its VMAF), `sha`, and `sameBytes`;
 * `plan` the chain, mode, output size, and bitrate cap. A row that did not run, or failed, keeps
 * no measure. An `ok` row missing a measure fails, naming it: the GPU engine time on a GPU path
 * (unless the driver counts cycles), and every other measure on any path.
 */
export const resultRow = (testCase, plan, measured) => {
  const duration = measured.duration;
  const perSecond = (value) => (Number.isFinite(value) && duration > 0 ? value / duration : Number.NaN);
  const total = measured.segments?.reduce((sum, segment) => sum + segment.bytes, 0);
  const peak = measured.segments === undefined ? Number.NaN : Math.max(...measured.segments.map((s) => s.bitsPerSecond));
  const cpu = measured.cpu === undefined ? Number.NaN : measured.cpu.user + measured.cpu.system;
  const engines = measured.engines?.nanoseconds;
  const engine = (name) => (engines === undefined ? Number.NaN : (engines[name] ?? 0) / 1e9);
  const named = {
    build: testCase.build,
    path: testCase.path,
    codec: testCase.codec,
    size: String(testCase.size),
    scene: testCase.scene,
    status: measured.status ?? "ok",
    chain: plan?.chain ?? "",
    mode: plan?.mode ?? "",
    output: plan?.width === undefined ? "" : `${plan.width}x${plan.height}`,
    cap_kbps: plan?.bitrate === undefined ? "" : fixed(plan.bitrate / 1000, 0),
  };
  const measures = {
    seconds: fixed(duration, 3),
    frames: measured.frames === undefined ? "" : String(measured.frames),
    vmaf: fixed(measured.vmaf?.mean, 2),
    vmaf_p5: fixed(measured.vmaf?.p5, 2),
    vmaf_scene: fixed(measured.vmafScene?.mean, 2),
    ssim: fixed(measured.ssim?.mean, 4),
    repaired: fixed(measured.repair?.vmaf, 2),
    avg_kbps: fixed(total === undefined ? Number.NaN : (total * 8) / duration / 1000, 0),
    peak_kbps: fixed(peak / 1000, 0),
    peak_cap: plan?.bitrate === undefined ? "" : fixed(peak / plan.bitrate, 2),
    keys: measured.keys === undefined ? "" : keysCell(measured.keys),
    first_s: fixed(measured.firstFragmentSeconds, 2),
    fps: fixed(measured.frames / measured.encodeSeconds, 0),
    steady_fps: fixed(measured.steadyFps, 0),
    cpu_s: fixed(perSecond(cpu), 2),
    gpu_video_s: fixed(perSecond(engine("video")), 3),
    gpu_enhance_s: fixed(perSecond(engine("video-enhance")), 3),
    gpu_render_s: fixed(perSecond(engine("render") + engine("compute")), 3),
    same_bytes: measured.sameBytes === undefined ? "" : measured.sameBytes ? "yes" : "no",
    bytes_sha: measured.sha ?? "",
  };
  const blank = Object.fromEntries(MEASURES.map((column) => [column, ""]));
  if (named.status !== "ok") return { ...named, ...blank };
  const optional = new Set([
    "same_bytes",
    ...(testCase.path === "cpu" || measured.engines?.cycles ? ["gpu_video_s", "gpu_enhance_s", "gpu_render_s"] : []),
  ]);
  const missing = MEASURES.filter((column) => !optional.has(column) && measures[column] === "");
  if (missing.length > 0) return { ...named, ...blank, status: `failed: not measured: ${missing.join(", ")}` };
  return { ...named, ...measures };
};

/** Rows as TSV with a header line. */
export const toTsv = (rows) =>
  [COLUMNS.join("\t"), ...rows.map((row) => COLUMNS.map((column) => row[column] ?? "").join("\t"))].join("\n") + "\n";

/** Rows from TSV with a header line. */
export const fromTsv = (text) => {
  const [header, ...lines] = String(text).split("\n").filter((line) => line !== "");
  const names = header.split("\t");
  return lines.map((line) => Object.fromEntries(line.split("\t").map((value, index) => [names[index], value])));
};

const rowKey = (row) => `${row.build}|${row.path}|${row.codec}|${row.size}|${row.scene}`;
const lineKey = (row) => `${row.build}|${row.path}|${row.codec}|${row.size}`;

const number = (text) => (text === undefined || text === "" ? Number.NaN : Number(text));

const mean = (values) => (values.length === 0 ? Number.NaN : values.reduce((sum, value) => sum + value, 0) / values.length);

/** Whether a scene id is the table's HDR scene, whose reference is a tone map of its own. */
const isHdr = (scene) => SCENES.find((each) => each.id === scene)?.hdr === true;

/** Rows grouped by build, path, codec, and size, in the order they first appear. */
const linesOf = (rows) => {
  const groups = new Map();
  for (const row of rows) groups.set(lineKey(row), [...(groups.get(lineKey(row)) ?? []), row]);
  return groups;
};

/**
 * The figures of one line over exactly the SDR scenes in `scenes` (each `ok` in `rows`): means of
 * VMAF, SSIM, average bitrate, time to the first fragment, frames a second (both kinds), CPU and
 * video engine seconds per second; the worst scene's VMAF; the highest peak against the cap; and
 * the keyframes summed.
 */
const figures = (rows, scenes) => {
  const ok = scenes.map((scene) => rows.find((row) => row.scene === scene));
  const column = (name) => ok.map((row) => number(row[name]));
  const keys = ok.map((row) => /^(\d+)(?:\+(\d+) late)?\/(\d+)(?: \+(\d+) extra)?$/.exec(row.keys)?.slice(1).map((value) => Number(value ?? 0)) ?? [0, 0, 0, 0]);
  return {
    vmaf: mean(column("vmaf")),
    worstVmaf: ok.length === 0 ? Number.NaN : Math.min(...column("vmaf")),
    vmafScene: mean(column("vmaf_scene")),
    ssim: mean(column("ssim")),
    kbps: mean(column("avg_kbps")),
    peakCap: ok.length === 0 ? Number.NaN : Math.max(...column("peak_cap")),
    keyed: keys.reduce((sum, [keyed]) => sum + keyed, 0),
    late: keys.reduce((sum, [, late]) => sum + late, 0),
    planned: keys.reduce((sum, [, , planned]) => sum + planned, 0),
    extra: keys.reduce((sum, [, , , extra]) => sum + extra, 0),
    first: mean(column("first_s")),
    fps: mean(column("fps")),
    steadyFps: mean(column("steady_fps")),
    cpu: mean(column("cpu_s")),
    gpu: ok.every((row) => row.gpu_video_s !== "") ? mean(column("gpu_video_s")) : Number.NaN,
  };
};

/**
 * One line per build, path, codec, and size. Its means are over the SDR scenes that measured
 * (`scenes`), out of `of`, and the scenes that did not are named (`left`); the HDR scene's VMAF
 * stands apart (`hdrVmaf`), as its reference is a copy of the CPU path's tone map, which a GPU
 * path's own curve differs from.
 */
export const summarize = (rows) =>
  [...linesOf(rows).values()].map((group) => {
    const [first] = group;
    const sdr = group.filter((row) => !isHdr(row.scene));
    const scenes = sdr.filter((row) => row.status === "ok").map((row) => row.scene);
    const hdr = group.find((row) => isHdr(row.scene));
    return {
      build: first.build,
      path: first.path,
      codec: first.codec,
      size: first.size,
      scenes: scenes.length,
      of: sdr.length,
      left: group.filter((row) => row.status !== "ok").map((row) => row.scene),
      hdrVmaf: hdr?.status === "ok" ? number(hdr.vmaf) : Number.NaN,
      ...figures(group, scenes),
    };
  });

const markdownTable = (header, lines) =>
  [`| ${header.join(" | ")} |`, `| ${header.map(() => "---").join(" | ")} |`, ...lines.map((line) => `| ${line.join(" | ")} |`)].join("\n");

/**
 * What a summary's columns hold, for the head of a table: the HDR scene apart, a session's start
 * rather than steady playback, the peak window, and VMAF at the output's own size.
 */
export const SUMMARY_NOTES = [
  "Means are over the SDR scenes that measured (`scenes`); `not measured` names the others, whose reasons the rows give. The HDR scene's VMAF stands apart (`HDR VMAF vs CPU tone map`): its reference is a copy of the CPU path's tone map, so on a GPU row it measures that path's tone curve against the CPU's as well as its encode.",
  "Each clip is a session's start: segments of 1, 1, 2, 2, 2 s and the rest, six keyframes in 12 s where steady playback's 4 s segments have three, so `kb/s` is a start's rate. `peak/cap` is the highest segment's rate over `-maxrate`; a 1 s segment opening with a keyframe may hold the 2 s buffer as well, up to three times the cap within the VBV.",
  "At the table's caps the GPU paths' HDR rows sit at VMAF's ceiling: libplacebo's map scores 100.00 at 2000 kb/s, where the CPU path's own map scores 98.22, and 99.25 at half that rate, so neither the HDR column nor the HDR rows (`vs CPU tone map`) rank the paths: each compares one path before and after a change.",
  // A single reading repeats only to within a factor of two: of 60 GPU rows run twice with the same
  // bytes, 5 differed by more than half.
  "`video s/s` is the GPU engine's busy seconds a second of video, the median of each encode's runs; between two runs of identical bytes the medians still differed up to 2.5 times (16 of 167 GPU rows by more than 1.5 times), so it shows where a GPU spends its time and decides nothing.",
  "VMAF (vmaf_v0.6.1) and SSIM are at the output's own size against the scene scaled to it; `VMAF at scene size` scores the output scaled up to the scene's own, and moves on the fast scene where VMAF at the output's size reaches the model's ceiling: it decides a rate control change, and VMAF at the output's size stays as what the encode lost at its own size. `fps` is the encode's own pictures a second, `steady fps` those after the first fragment; `first s` includes the program's start-up, given per build above.",
];

/** The summary as a Markdown table. */
export const summaryMarkdown = (rows) =>
  markdownTable(
    ["build", "path", "codec", "size", "scenes", "VMAF", "worst", "VMAF at scene size", "SSIM", "kb/s", "peak/cap", "keys", "first s", "fps", "steady fps", "CPU s/s", "video s/s", "HDR VMAF vs CPU tone map", "not measured"],
    summarize(rows).map((line) => [
      line.build,
      line.path,
      line.codec,
      line.size,
      line.scenes === line.of ? String(line.scenes) : `${line.scenes} of ${line.of}`,
      fixed(line.vmaf, 1),
      fixed(line.worstVmaf, 1),
      fixed(line.vmafScene, 1),
      fixed(line.ssim, 4),
      fixed(line.kbps, 0),
      fixed(line.peakCap, 2),
      line.scenes === 0 ? "" : keysCell(line),
      fixed(line.first, 2),
      fixed(line.fps, 0),
      fixed(line.steadyFps, 0),
      fixed(line.cpu, 2),
      fixed(line.gpu, 3),
      fixed(line.hdrVmaf, 1),
      line.left.join(", "),
    ]),
  );

/** Every row as a Markdown table, one line per encode, with its chain and mode. */
export const rowsMarkdown = (rows) =>
  markdownTable(
    ["build", "path", "codec", "size", "scene", "status", "chain", "mode", "VMAF", "p5", "VMAF at scene size", "SSIM", "re-paired +VMAF", "kb/s", "peak/cap", "keys", "first s", "fps", "steady fps", "CPU s/s", "video s/s"],
    rows.map((row) => [
      row.build,
      row.path,
      row.codec,
      row.size,
      // An HDR scene's VMAF is against the CPU path's tone map, not a ranking of paths (`SUMMARY_NOTES`).
      isHdr(row.scene) ? `${row.scene} (vs CPU tone map)` : row.scene,
      row.status,
      row.chain,
      row.mode,
      row.vmaf,
      row.vmaf_p5,
      row.vmaf_scene,
      row.ssim,
      row.repaired,
      row.avg_kbps,
      row.peak_cap,
      row.keys,
      row.first_s,
      row.fps,
      row.steady_fps,
      row.cpu_s,
      row.gpu_video_s,
    ]),
  );

const change = (before, after, digits) => `${fixed(before, digits) || "—"} → ${fixed(after, digits) || "—"}`;

const percent = (before, after) =>
  Number.isFinite(before) && Number.isFinite(after) && before !== 0 ? `${after >= before ? "+" : ""}${(((after - before) / before) * 100).toFixed(0)} %` : "";

/** The distinct values of `column` among a line's rows that ran, joined. */
const distinct = (rows, column) => [...new Set(rows.map((row) => row[column]).filter((value) => value !== ""))].join(", ");

/**
 * Two runs side by side, one line per build, path, codec, and size both measured. Each side's
 * means are over the same SDR scenes, those `ok` in both runs, and the scenes left out are named
 * with the side that did not measure them; a line with none in common prints no figures. A chain,
 * rate control mode, output size, or bitrate cap that differs between the runs is printed both
 * ways, as the figures beside it are then another encode's. Lines only one run has are listed
 * after.
 */
export const compareMarkdown = (beforeRows, afterRows) => {
  const before = linesOf(beforeRows);
  const after = linesOf(afterRows);
  const lines = [...after].flatMap(([key, now]) => {
    const old = before.get(key);
    if (old === undefined) return [];
    const okIn = (rows) => new Set(rows.filter((row) => row.status === "ok" && !isHdr(row.scene)).map((row) => row.scene));
    const [okBefore, okAfter] = [okIn(old), okIn(now)];
    const sceneIds = [...new Set([...old, ...now].map((row) => row.scene))].filter((scene) => !isHdr(scene));
    const common = sceneIds.filter((scene) => okBefore.has(scene) && okAfter.has(scene));
    const left = sceneIds
      .filter((scene) => !common.includes(scene))
      .map((scene) => `${scene} (${[okBefore.has(scene) ? "" : "before", okAfter.has(scene) ? "" : "after"].filter(Boolean).join(", ")})`);
    const [was, is] = [figures(old, common), figures(now, common)];
    const hdr = (rows) => rows.find((row) => isHdr(row.scene) && row.status === "ok");
    const changed = ["chain", "mode", "output", "cap_kbps"].flatMap((column) => {
      const [from, to] = [distinct(old, column), distinct(now, column)];
      return from === to ? [] : [`${column} ${from || "—"} → ${to || "—"}`];
    });
    const [first] = now;
    return [
      [
        first.build,
        first.path,
        first.codec,
        first.size,
        String(common.length),
        change(was.vmaf, is.vmaf, 1),
        change(was.worstVmaf, is.worstVmaf, 1),
        change(was.vmafScene, is.vmafScene, 1),
        change(was.kbps, is.kbps, 0),
        percent(was.kbps, is.kbps),
        change(was.peakCap, is.peakCap, 2),
        common.length === 0 ? "" : `${keysCell(was)} → ${keysCell(is)}`,
        change(was.first, is.first, 2),
        change(was.fps, is.fps, 0),
        percent(was.fps, is.fps),
        change(was.cpu, is.cpu, 2),
        change(number(hdr(old)?.vmaf), number(hdr(now)?.vmaf), 1),
        changed.join("; "),
        left.join(", "),
      ],
    ];
  });
  const unmatched = [
    ...[...after.keys()].filter((key) => !before.has(key)).map((key) => `after only: ${key.replaceAll("|", " ")}`),
    ...[...before.keys()].filter((key) => !after.has(key)).map((key) => `before only: ${key.replaceAll("|", " ")}`),
  ];
  return [
    markdownTable(
      ["build", "path", "codec", "size", "scenes", "VMAF", "worst", "VMAF at scene size", "kb/s", "Δ kb/s", "peak/cap", "keys", "first s", "fps", "Δ fps", "CPU s/s", "HDR VMAF vs CPU tone map", "changed", "left out"],
      lines,
    ),
    ...unmatched.map((line) => `- ${line}`),
  ].join("\n");
};

/**
 * The CPUs a cgroup v2 `cpu.max` file allows: `200000 100000` two, `max 100000` (or a file not
 * read) none, which is what a run records.
 */
export const cpuQuotaOf = (text) => {
  const [quota, period] = String(text).trim().split(/\s+/);
  return quota === undefined || quota === "max" || !(Number(quota) > 0) || !(Number(period) > 0) ? null : Number(quota) / Number(period);
};

/** The user drivers of every device a run opened, by build and path, as one line each. */
const userDrivers = (environment) =>
  Object.entries(environment.devices ?? {})
    .flatMap(([where, found]) => (found.devices ?? []).map((device) => `${where} ${device.node}: ${device.userDriver}`))
    .toSorted();

/**
 * The first picture's time in ffprobe's `frame=pts_time` CSV, whose line for a frame carrying side
 * data ends in a comma (`0.083000,`).
 */
export const firstPictureTime = (csv) => Number(csv.split("\n")[0].split(",")[0]);

/** Each GPU a run opened, by its PCI id and the kernel driver bound to it. */
const gpuDevices = (environment) =>
  Object.entries(environment.devices ?? {})
    .flatMap(([where, found]) => (found.devices ?? []).map((device) => `${where} ${device.node}: ${device.pci} ${device.kernelDriver}`))
    .toSorted();

/**
 * Why two runs' figures cannot stand side by side, from their recorded environments: a scene cut
 * to other pictures, or to another file of them (its first time and bytes are the cut's own, and
 * the keyframes and bitrate follow them), a build of another version or image, another scorer,
 * model, or scorer build, another CPU or another count of CPUs the run could use, another kernel,
 * another GPU or its kernel or user driver, another library, another `--repeat`, another revision
 * of this tool, or a run made with uncommitted changes to this tool unless `dirty` allows it.
 * Empty when they can.
 */
export const incomparable = (before, after, { dirty = false } = {}) => {
  const problems = [];
  const scenes = new Map((before.scenes ?? []).map((scene) => [scene.id, scene]));
  for (const scene of after.scenes ?? []) {
    const old = scenes.get(scene.id);
    if (old !== undefined && old.pictureSha !== scene.pictureSha) problems.push(`scene ${scene.id} holds other pictures (${old.pictureSha} → ${scene.pictureSha})`);
    else if (old !== undefined && old.fileSha !== scene.fileSha) {
      problems.push(`scene ${scene.id} is another file of the same pictures (first picture at ${old.firstTime} → ${scene.firstTime} s, cut by ${old.cutBy} → ${scene.cutBy})`);
    }
  }
  for (const [build, now] of Object.entries(after.builds ?? {})) {
    const old = before.builds?.[build];
    if (old === undefined) continue;
    if (old.version !== now.version) problems.push(`build ${build} is another ffmpeg (${old.version} → ${now.version})`);
    if (old.imageId !== now.imageId) problems.push(`build ${build} comes from another image (${old.imageId} → ${now.imageId})`);
    if (old.store !== now.store) problems.push(`build ${build} is another package (${old.store} → ${now.store})`);
  }
  if (before.scorer?.version !== after.scorer?.version || before.scorer?.vmafModel !== after.scorer?.vmafModel) {
    problems.push(`another scorer (${before.scorer?.version} ${before.scorer?.vmafModel} → ${after.scorer?.version} ${after.scorer?.vmafModel})`);
  }
  if (before.host?.cpu !== after.host?.cpu) problems.push(`another CPU (${before.host?.cpu} → ${after.host?.cpu})`);
  const differs = (what, read) => {
    const [from, to] = [read(before), read(after)].map((value) => JSON.stringify(value ?? null));
    if (from !== to) problems.push(`${what} (${from} → ${to})`);
  };
  differs("another count of CPUs the run could use", (environment) => environment.host?.usableCpus);
  differs("another CPU quota", (environment) => environment.host?.cpuQuota);
  differs("another kernel", (environment) => environment.host?.kernel);
  differs("another GPU user driver", userDrivers);
  differs("another library", (environment) => environment.library);
  differs("another --repeat", (environment) => environment.repeat);
  differs("another revision of this tool", (environment) => environment.tool?.revision);
  differs("another scorer build", (environment) => environment.scorer?.ffmpeg);
  differs("another GPU or kernel driver", gpuDevices);
  const edited = editedRuns(before, after);
  if (!dirty && edited !== undefined) problems.push(`${edited} used this tool with uncommitted changes (--allow-dirty sets them side by side anyway)`);
  return problems;
};

/** Which of two runs used this tool with uncommitted changes: "the first run", "the second run", "both runs", or none. */
const editedRuns = (before, after) => {
  const edited = [before.tool?.dirty === true ? "the first run" : "", after.tool?.dirty === true ? "the second run" : ""].filter(Boolean);
  return edited.length === 2 ? "both runs" : edited[0];
};

/**
 * What two runs differ in that moves figures without making them incomparable, or that a reader of
 * their comparison must know, said above it: a run made with uncommitted changes to this tool (set
 * side by side only with `--allow-dirty`), and a build's Mesa shader cache cold in one run and
 * warm in the other, which moves `first s` on its GPU paths.
 */
export const compareNotes = (before, after) => {
  const edited = editedRuns(before, after);
  return [
    ...(edited === undefined ? [] : [`${edited[0].toUpperCase()}${edited.slice(1)} used this tool with uncommitted changes: ${edited === "both runs" ? "their" : "its"} figures may come from code no commit holds.`]),
    ...Object.entries(after.builds ?? {}).flatMap(([build, now]) => {
      const old = before.builds?.[build];
      if (old === undefined || (old.shaderCacheFiles > 0) === (now.shaderCacheFiles > 0)) return [];
      const state = (files) => (files > 0 ? `warm (${files} files)` : "cold");
      return [`build ${build}'s Mesa shader cache was ${state(old.shaderCacheFiles)} in the first run and ${state(now.shaderCacheFiles)} in the second: \`first s\` on its GPU paths moves with it.`];
    }),
  ];
};

/** Rows of `after` whose bytes differ from the same encode in `before` (`bytes_sha`). */
export const changedEncodes = (beforeRows, afterRows) => {
  const before = new Map(beforeRows.map((row) => [rowKey(row), row]));
  return afterRows.filter((row) => {
    const old = before.get(rowKey(row));
    return old !== undefined && old.bytes_sha !== row.bytes_sha;
  });
};
