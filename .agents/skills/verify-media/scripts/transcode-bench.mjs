// The transcode benchmark's table and arithmetic: which scenes, sizes, paths, codecs, and ffmpeg
// builds it measures, and how it reads what one encode did (CPU and GPU time, the bytes of each
// planned segment, keyframes, VMAF and SSIM) into one result row, a table, and a comparison of two
// runs. `transcode-bench-run.mjs` runs the encodes; this file has no side effects.

/**
 * The stretches every encode reads, cut from the demo library by stream copy from a keyframe, so
 * the encoders see the source's own codec and the GPU paths decode it on the device. Each is 12 s:
 * a session starting at its first frame plans segments of 1, 1, 2, 2, 2, and 4 s, as the media
 * service plans any start, so the table holds the short first segments and one whole one. They
 * were chosen by ITU-T P.910's spatial (SI) and temporal (TI) information, measured per frame at
 * half size over each title (`why` gives each stretch's mean SI and TI, and its share of frames at
 * a scene cut): the corners of that plane, where rate control fails differently, plus the two
 * sources that are not clean animation.
 */
export const SCENES = [
  {
    id: "static",
    file: "Movies/Cosmos Laundromat - First Cycle (2015)/Cosmos Laundromat - First Cycle (2015).mp4",
    start: 74.666667,
    duration: 12,
    height: 804,
    hdr: false,
    why: "a still landscape of grass and sky: SI 49.9, TI 2.2, below every title's 10th percentile of TI (4.5 to 6.8); 1 cut frame",
  },
  {
    id: "detailed",
    file: "Movies/Cosmos Laundromat - First Cycle (2015)/Cosmos Laundromat - First Cycle (2015).mp4",
    start: 570.666667,
    duration: 12,
    height: 804,
    hdr: false,
    why: "rows of washing machines in a slow move: SI 109.4, the highest SI of any stretch in the films' running time; TI 19.3; no cut",
  },
  {
    id: "fast",
    file: "Movies/Tears of Steel (2012)/Tears of Steel (2012).mov",
    start: 272.083333,
    duration: 12,
    height: 800,
    hdr: false,
    why: "live action, a fast camera move along a canal: TI 42.6, the highest TI of any stretch without a cut, above every title's 90th percentile (35.3 to 36.7); SI 72.8",
  },
  {
    id: "grain",
    file: "Shows/Pioneer One (2010)/Season 01/Pioneer One (2010) - S01E01 - Earthfall.mp4",
    start: 612.737604,
    duration: 12,
    height: 720,
    hdr: false,
    why: "live action shot on video, a man walking over grass and paving, its camera noise in every frame: SI 82.0, TI 11.0; 1 cut frame; 1280x720 at 23.976",
  },
  {
    id: "hdr",
    file: "Movies/[movies] Feature Test (2010)/[movies] Feature Test (2010) {edition-HDR10 HEVC}.mkv",
    start: 250.875,
    duration: 12,
    height: 818,
    hdr: true,
    why: "HDR10 HEVC 10-bit, Sintel's market (the Feature Test is Sintel's first 300 s): SI 70.5, TI 33.8 in its SDR version; no cut",
  },
];

/** The output heights measured: each caps the source's 818 lines or less, as a viewer's cap does. */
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
 * Every encode for the chosen builds, paths, codecs, sizes, and scenes (by id), in the order they
 * run, without a size that repeats a smaller one's output for a scene.
 */
export const casesOf = ({ builds, paths, codecs, sizes, scenes }) =>
  builds.flatMap((build) =>
    paths.flatMap((path) =>
      codecs.flatMap((codec) =>
        sizes.flatMap((size) =>
          scenes
            .filter((id) => !repeats(SCENES.find((scene) => scene.id === id), size, sizes))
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

// ------------------------------------------------------------------------------- CPU and GPU time

const SHELL_TIME = /^(\d+)m([\d.]+)s\s+(\d+)m([\d.]+)s$/;

/**
 * The user and system seconds of a shell's children, from bash's `times`: its second line, which
 * counts every child the shell waited for and their own waited-for children, so a run started
 * through a sandbox counts its ffmpeg. Undefined when the text holds no such line.
 */
export const parseTimes = (text) => {
  const lines = String(text)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => SHELL_TIME.test(line));
  const children = lines.at(1);
  if (children === undefined) return undefined;
  const [, um, us, sm, ss] = SHELL_TIME.exec(children);
  return { user: Number(um) * 60 + Number(us), system: Number(sm) * 60 + Number(ss) };
};

// The i915 driver names its engines; xe counts cycles per engine class.
const ENGINE_CLASSES = { rcs: "render", bcs: "copy", vcs: "video", vecs: "video-enhance", ccs: "compute" };

/**
 * One reading of a process's DRM file descriptors: the text of each `/proc/<pid>/fdinfo/<fd>`.
 * Returns each GPU client's counters by engine (nanoseconds on i915, cycles on xe), keyed by its
 * client id, since two descriptors of one client report the same counters.
 */
export const readFdinfo = (texts) => {
  const clients = new Map();
  for (const text of texts) {
    const id = /^drm-client-id:\s*(\d+)/m.exec(text)?.[1];
    if (id === undefined) continue;
    const engines = clients.get(id) ?? {};
    for (const [, key, value] of String(text).matchAll(/^drm-([a-z-]+):\s*(\d+)/gm)) {
      const engine = /^engine-([a-z-]+)$/.exec(key)?.[1] ?? ENGINE_CLASSES[/^cycles-([a-z]+)$/.exec(key)?.[1]];
      if (engine === undefined || engine.startsWith("capacity")) continue;
      engines[engine] = Math.max(engines[engine] ?? 0, Number(value));
    }
    clients.set(id, engines);
  }
  return clients;
};

/**
 * The engine time a run used, from its readings in order: each client's last counters (they only
 * grow), summed over clients. Clients that closed before the last reading keep their last counters.
 */
export const engineTotals = (readings) => {
  const last = new Map();
  for (const reading of readings) for (const [id, engines] of reading) last.set(id, engines);
  const totals = {};
  for (const engines of last.values()) {
    for (const [engine, value] of Object.entries(engines)) totals[engine] = (totals[engine] ?? 0) + value;
  }
  return totals;
};

// ------------------------------------------------------------------------------------- the clips

/**
 * The presentation time a cut clip is whole up to: a stream copy ends in decode order, so the last
 * pictures it holds can skip the one a reordered picture after the cut would have shown. Returns
 * the time of the last picture before the first gap longer than one and a half frames, or none
 * when the pictures run without one. `times` are the decoded pictures' times, in order.
 */
export const wholeUntil = (times, frameDuration) => {
  const gap = times.findIndex((time, index) => index > 0 && time - times[index - 1] > frameDuration * 1.5);
  return gap < 0 ? undefined : times[gap - 1];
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
 * frame and a half, the frame after (a start the plan rounded to the millisecond above a frame's
 * exact time forces the next frame); `missing`, the starts with neither. The service starts each
 * segment it serves at the first keyframe in it, so a late keyframe moves a segment's first
 * picture by a frame, and a missing one leaves the segment empty.
 */
export const keyframesAt = (packets, starts, frameDuration) => {
  const keys = packets.filter((packet) => packet.key).map((packet) => packet.time);
  const exact = (start) => keys.some((time) => Math.abs(time - start) <= frameDuration / 2);
  const late = (start) => keys.some((time) => time > start && time - start <= frameDuration * 1.5);
  return {
    planned: starts.length,
    keyed: starts.filter(exact).length,
    late: starts.filter((start) => !exact(start) && late(start)).length,
    missing: starts.filter((start) => !exact(start) && !late(start)),
  };
};

/** The keyframes as a cell: `6/6`, or `1+5 late/6` when some land a frame after their start. */
const keysCell = ({ planned, keyed, late }) => (late === 0 ? `${keyed}/${planned}` : `${keyed}+${late} late/${planned}`);

// ----------------------------------------------------------------------------------------- quality

/** The `p`th percentile (0 to 100) of `values`, by the nearest rank; NaN when empty. */
export const percentile = (values, p) => {
  if (values.length === 0) return Number.NaN;
  const sorted = values.toSorted((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
};

/**
 * libvmaf's JSON log (`log_fmt=json`): the per-frame VMAF's mean, its 5th percentile (the worst
 * stretch a viewer notices), its minimum, and the frame count. Undefined when the log has no
 * frames, which a reader must take as not measured.
 */
export const parseVmaf = (json) => {
  const frames = (JSON.parse(String(json)).frames ?? []).map((frame) => frame.metrics?.vmaf).filter(Number.isFinite);
  if (frames.length === 0) return undefined;
  return {
    mean: frames.reduce((sum, value) => sum + value, 0) / frames.length,
    p5: percentile(frames, 5),
    min: Math.min(...frames),
    frames: frames.length,
  };
};

/**
 * The mean of the `All` SSIM of each frame in ffmpeg's `ssim` stats file, and the frame count.
 * Undefined when it holds no frames.
 */
export const parseSsim = (text) => {
  const values = [...String(text).matchAll(/\bAll:([\d.]+)/g)].map((match) => Number(match[1]));
  if (values.length === 0) return undefined;
  return { mean: values.reduce((sum, value) => sum + value, 0) / values.length, frames: values.length };
};

// ------------------------------------------------------------------------------------- the table

/** The columns of a result row, in the order the TSV holds them. */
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
  "frames",
  "vmaf",
  "vmaf_p5",
  "ssim",
  "avg_kbps",
  "peak_kbps",
  "peak_cap",
  "keys",
  "first_s",
  "fps",
  "cpu_s",
  "gpu_video_s",
  "gpu_enhance_s",
  "gpu_render_s",
  "bytes_sha",
];

const fixed = (value, digits) => (Number.isFinite(value) ? value.toFixed(digits) : "");

/**
 * One result row from a planned case and what its run and scoring measured. `measured` holds the
 * run's `wallSeconds`, `firstFragmentSeconds`, `cpu` ({ user, system }), `engines` (nanoseconds),
 * `packets`, `segments`, `keys`, `vmaf`, `ssim`, `frames`, `sha`; `plan` the chain, mode, output
 * size, and bitrate cap. A measure that is missing leaves its cell empty, never zero.
 */
export const resultRow = (testCase, plan, measured) => {
  const duration = measured.duration;
  const perSecond = (value) => (Number.isFinite(value) && duration > 0 ? value / duration : Number.NaN);
  const total = measured.segments?.reduce((sum, segment) => sum + segment.bytes, 0);
  const peak = measured.segments === undefined ? Number.NaN : Math.max(...measured.segments.map((s) => s.bitsPerSecond));
  const cpu = measured.cpu === undefined ? Number.NaN : measured.cpu.user + measured.cpu.system;
  const engine = (name) => (measured.engines === undefined ? Number.NaN : (measured.engines[name] ?? 0) / 1e9);
  return {
    build: testCase.build,
    path: testCase.path,
    codec: testCase.codec,
    size: String(testCase.size),
    scene: testCase.scene,
    status: measured.status ?? "ok",
    chain: plan?.chain ?? "",
    mode: plan?.mode ?? "",
    output: plan === undefined ? "" : `${plan.width}x${plan.height}`,
    cap_kbps: plan === undefined ? "" : fixed(plan.bitrate / 1000, 0),
    frames: measured.frames === undefined ? "" : String(measured.frames),
    vmaf: fixed(measured.vmaf?.mean, 2),
    vmaf_p5: fixed(measured.vmaf?.p5, 2),
    ssim: fixed(measured.ssim?.mean, 4),
    avg_kbps: fixed(total === undefined ? Number.NaN : (total * 8) / duration / 1000, 0),
    peak_kbps: fixed(peak / 1000, 0),
    peak_cap: plan === undefined ? "" : fixed(peak / plan.bitrate, 2),
    keys: measured.keys === undefined ? "" : keysCell(measured.keys),
    first_s: fixed(measured.firstFragmentSeconds, 2),
    fps: fixed(measured.frames / measured.wallSeconds, 0),
    cpu_s: fixed(perSecond(cpu), 2),
    gpu_video_s: fixed(perSecond(engine("video")), 3),
    gpu_enhance_s: fixed(perSecond(engine("video-enhance")), 3),
    gpu_render_s: fixed(perSecond(engine("render") + engine("compute")), 3),
    bytes_sha: measured.sha ?? "",
  };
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

const number = (text) => (text === undefined || text === "" ? Number.NaN : Number(text));

const mean = (values) => {
  const finite = values.filter(Number.isFinite);
  return finite.length === 0 ? Number.NaN : finite.reduce((sum, value) => sum + value, 0) / finite.length;
};

/**
 * One line per build, path, codec, and size: the scenes' mean VMAF and its worst scene, the mean
 * SSIM, the scenes' mean average bitrate, the highest segment peak against the cap, the planned
 * keyframes found, the mean time to the first fragment, the mean frames a second, CPU seconds per
 * second of video, and the video engine's seconds per second, with how many scenes ran and how
 * many failed.
 */
export const summarize = (rows) => {
  const groups = new Map();
  for (const row of rows) {
    const key = `${row.build}|${row.path}|${row.codec}|${row.size}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return [...groups.values()].map((group) => {
    const ok = group.filter((row) => row.status === "ok");
    const [first] = group;
    const keys = ok.map((row) => /^(\d+)(?:\+(\d+) late)?\/(\d+)$/.exec(row.keys)?.slice(1).map((value) => Number(value ?? 0)) ?? [0, 0, 0]);
    return {
      build: first.build,
      path: first.path,
      codec: first.codec,
      size: first.size,
      scenes: group.length,
      failed: group.length - ok.length,
      vmaf: mean(ok.map((row) => number(row.vmaf))),
      worstVmaf: Math.min(...ok.map((row) => number(row.vmaf)).filter(Number.isFinite)),
      ssim: mean(ok.map((row) => number(row.ssim))),
      kbps: mean(ok.map((row) => number(row.avg_kbps))),
      peakCap: Math.max(...ok.map((row) => number(row.peak_cap)).filter(Number.isFinite)),
      keyed: keys.reduce((sum, [keyed]) => sum + keyed, 0),
      late: keys.reduce((sum, [, late]) => sum + late, 0),
      planned: keys.reduce((sum, [, , planned]) => sum + planned, 0),
      first: mean(ok.map((row) => number(row.first_s))),
      fps: mean(ok.map((row) => number(row.fps))),
      cpu: mean(ok.map((row) => number(row.cpu_s))),
      gpu: mean(ok.map((row) => number(row.gpu_video_s))),
    };
  });
};

const markdownTable = (header, lines) =>
  [`| ${header.join(" | ")} |`, `| ${header.map(() => "---").join(" | ")} |`, ...lines.map((line) => `| ${line.join(" | ")} |`)].join("\n");

/** The summary as a Markdown table. */
export const summaryMarkdown = (rows) =>
  markdownTable(
    ["build", "path", "codec", "size", "VMAF", "worst", "SSIM", "kb/s", "peak/cap", "keys", "first s", "fps", "CPU s/s", "video s/s", "failed"],
    summarize(rows).map((line) => [
      line.build,
      line.path,
      line.codec,
      line.size,
      fixed(line.vmaf, 1),
      fixed(line.worstVmaf, 1),
      fixed(line.ssim, 4),
      fixed(line.kbps, 0),
      fixed(line.peakCap, 2),
      keysCell(line),
      fixed(line.first, 2),
      fixed(line.fps, 0),
      fixed(line.cpu, 2),
      fixed(line.gpu, 3),
      line.failed === 0 ? "" : `${line.failed}/${line.scenes}`,
    ]),
  );

/** Every row as a Markdown table, one line per encode. */
export const rowsMarkdown = (rows) =>
  markdownTable(
    ["build", "path", "codec", "size", "scene", "status", "VMAF", "p5", "SSIM", "kb/s", "peak/cap", "keys", "first s", "fps", "CPU s/s", "video s/s"],
    rows.map((row) => [
      row.build,
      row.path,
      row.codec,
      row.size,
      row.scene,
      row.status,
      row.vmaf,
      row.vmaf_p5,
      row.ssim,
      row.avg_kbps,
      row.peak_cap,
      row.keys,
      row.first_s,
      row.fps,
      row.cpu_s,
      row.gpu_video_s,
    ]),
  );

const change = (before, after, digits) =>
  Number.isFinite(before) && Number.isFinite(after) ? `${fixed(before, digits)} → ${fixed(after, digits)}` : `${fixed(before, digits) || "—"} → ${fixed(after, digits) || "—"}`;

const percent = (before, after) =>
  Number.isFinite(before) && Number.isFinite(after) && before !== 0 ? `${after >= before ? "+" : ""}${(((after - before) / before) * 100).toFixed(0)} %` : "";

/**
 * Two runs side by side, one line per build, path, codec, and size both measured: VMAF, worst
 * scene, average bitrate and its change, the highest peak against the cap, keyframes, the first
 * fragment's time, frames a second and its change, and CPU seconds per second. Lines only one run has are listed after.
 */
export const compareMarkdown = (beforeRows, afterRows) => {
  const before = new Map(summarize(beforeRows).map((line) => [`${line.build}|${line.path}|${line.codec}|${line.size}`, line]));
  const after = summarize(afterRows);
  const lines = after.flatMap((line) => {
    const old = before.get(`${line.build}|${line.path}|${line.codec}|${line.size}`);
    if (old === undefined) return [];
    return [
      [
        line.build,
        line.path,
        line.codec,
        line.size,
        change(old.vmaf, line.vmaf, 1),
        change(old.worstVmaf, line.worstVmaf, 1),
        change(old.kbps, line.kbps, 0),
        percent(old.kbps, line.kbps),
        change(old.peakCap, line.peakCap, 2),
        `${keysCell(old)} → ${keysCell(line)}`,
        change(old.first, line.first, 2),
        change(old.fps, line.fps, 0),
        percent(old.fps, line.fps),
        change(old.cpu, line.cpu, 2),
        old.failed + line.failed === 0 ? "" : `${old.failed} → ${line.failed}`,
      ],
    ];
  });
  const afterKeys = new Set(after.map((line) => `${line.build}|${line.path}|${line.codec}|${line.size}`));
  const unmatched = [
    ...after.filter((line) => !before.has(`${line.build}|${line.path}|${line.codec}|${line.size}`)).map((line) => `after only: ${line.build} ${line.path} ${line.codec} ${line.size}`),
    ...[...before.values()].filter((line) => !afterKeys.has(`${line.build}|${line.path}|${line.codec}|${line.size}`)).map((line) => `before only: ${line.build} ${line.path} ${line.codec} ${line.size}`),
  ];
  return [
    markdownTable(
      ["build", "path", "codec", "size", "VMAF", "worst", "kb/s", "Δ kb/s", "peak/cap", "keys", "first s", "fps", "Δ fps", "CPU s/s", "failed"],
      lines,
    ),
    ...unmatched.map((line) => `- ${line}`),
  ].join("\n");
};

/** Rows of `after` whose bytes differ from the same encode in `before` (`bytes_sha`). */
export const changedEncodes = (beforeRows, afterRows) => {
  const before = new Map(beforeRows.map((row) => [rowKey(row), row]));
  return afterRows.filter((row) => {
    const old = before.get(rowKey(row));
    return old !== undefined && old.bytes_sha !== row.bytes_sha;
  });
};
