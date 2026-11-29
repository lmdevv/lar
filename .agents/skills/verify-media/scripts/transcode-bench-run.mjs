#!/usr/bin/env node
// Runs the transcode benchmark (transcode-bench.mjs holds its table): cuts the scenes from the demo
// library, plans each encode with the media service's own code on each ffmpeg build
// (transcode-bench-plan.mjs), runs the service's ffmpeg arguments one at a time while it reads the
// run's CPU time, its GPU engine time, and when its first fragment lands, then scores every output
// against its scene with one scorer (VMAF and SSIM from NixOS's ffmpeg-full 9) and writes the
// table. verify-media.sh passes --root, --out, and --work.
//
//   transcode-bench-run.mjs --root DIR --out DIR --work DIR [--label L] [--source DIR|REV]
//     [--image IMG] [--ffmpeg9 DIR] [--builds 7.1,9] [--paths cpu,qsv,vaapi] [--codecs h264,hevc,av1]
//     [--sizes 480,720,1080] [--scenes ID,...] [--repeat N] [--jobs N] [--device NODE] [--keep]
//   transcode-bench-run.mjs compare BEFORE AFTER     (result folders, or labels under --out)
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { cpus, homedir, release } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

import * as Bench from "./transcode-bench.mjs";
import { loadService, plannerFor } from "./transcode-bench-plan.mjs";

const say = (message) => process.stderr.write(`transcode-bench: ${message}\n`);
const fail = (message) => {
  say(message);
  process.exit(1);
};

const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 1 << 28, ...options });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.slice(0, 3).join(" ")} failed (${result.status ?? result.signal}): ${(result.stderr ?? "").trim().split("\n").at(-1)}`);
  }
  return result.stdout;
};

const loadavg = () => readFileSync("/proc/loadavg", "utf8").split(" ").slice(0, 3).join(" ");

// ------------------------------------------------------------------------------------------ compare

if (process.argv[2] === "compare") {
  const { values, positionals } = parseArgs({ args: process.argv.slice(3), allowPositionals: true, options: { out: { type: "string" } } });
  const folder = (name) => (existsSync(join(name, "results.tsv")) ? name : join(values.out ?? ".", name));
  const [before, after] = positionals.map((name) => Bench.fromTsv(readFileSync(join(folder(name), "results.tsv"), "utf8")));
  if (before === undefined || after === undefined) fail("compare needs two result folders or labels");
  const changed = Bench.changedEncodes(before, after);
  process.stdout.write(`${Bench.compareMarkdown(before, after)}\n\n${changed.length} of ${after.length} encodes changed bytes.\n`);
  process.exit(0);
}

const { values: flags } = parseArgs({
  strict: true,
  options: {
    root: { type: "string" },
    out: { type: "string" },
    work: { type: "string" },
    label: { type: "string" },
    source: { type: "string" },
    image: { type: "string", default: "ghcr.io/lmdevv/media:main" },
    ffmpeg9: { type: "string" },
    builds: { type: "string" },
    paths: { type: "string" },
    codecs: { type: "string" },
    sizes: { type: "string" },
    scenes: { type: "string" },
    repeat: { type: "string", default: "1" },
    jobs: { type: "string", default: "4" },
    device: { type: "string", default: "/dev/dri/renderD128" },
    cache: { type: "string", default: join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "lar-verify-media") },
    keep: { type: "boolean", default: false },
  },
});

for (const name of ["root", "out", "work"]) if (flags[name] === undefined) fail(`--${name} is required`);

const root = resolve(flags.root);
const work = resolve(flags.work);
const choice = (() => {
  try {
    return {
      builds: Bench.pick(flags.builds, Bench.BUILDS, "build"),
      paths: Bench.pick(flags.paths, Object.keys(Bench.PATHS), "path"),
      codecs: Bench.pick(flags.codecs, Bench.CODECS, "codec"),
      sizes: Bench.pick(flags.sizes, Bench.SIZES, "size"),
      scenes: Bench.pick(flags.scenes, Bench.SCENES.map((scene) => scene.id), "scene"),
    };
  } catch (error) {
    return fail(error.message);
  }
})();
const repeat = Math.max(1, Number(flags.repeat));
const started = Date.now();
const loadStart = loadavg();

// ------------------------------------------------------------------------------------------- tools

const nixOut = (installable) => run("nix", ["build", "--no-link", "--print-out-paths", installable]).trim().split("\n")[0];

const ffmpeg9 = flags.ffmpeg9 ?? join(nixOut("nixpkgs#ffmpeg-full.bin"), "bin");
const bwrap = spawnSync("sh", ["-c", "command -v bwrap"], { encoding: "utf8" }).stdout.trim() || join(nixOut("nixpkgs#bubblewrap"), "bin/bwrap");

/** Paths a sandbox's tmpfs may not cover, as the image's own system folders sit there. */
const SYSTEM = new Set(["usr", "etc", "bin", "sbin", "lib", "lib64", "opt", "var", "dev", "proc", "sys"]);

/**
 * The image's ffmpeg 7.1 as host commands: its root filesystem, exported once per image into the
 * cache, run with bubblewrap over the host's /dev, so each run is a child of this process whose
 * CPU and GPU time it reads, and a run it kills dies with it. Only `work` is shared with it, at
 * the same path; the environment is cleared but for Mesa's shader cache, which the service sets.
 */
const imageTools = () => {
  const id = run("docker", ["image", "inspect", "--format", "{{.Id}}", flags.image]).trim().replace("sha256:", "");
  const revision = run("docker", ["image", "inspect", "--format", '{{index .Config.Labels "org.opencontainers.image.revision"}}', flags.image]).trim();
  const folder = join(flags.cache, "ffmpeg-image", id.slice(0, 16));
  if (!existsSync(join(folder, "rootfs", "usr", "bin", "ffmpeg"))) {
    say(`exporting ${flags.image}'s root filesystem into ${folder}`);
    const staging = `${folder}.partial`;
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(join(staging, "rootfs"), { recursive: true });
    const container = run("docker", ["create", "--network", "none", flags.image, "true"]).trim();
    try {
      run("sh", ["-c", 'docker export "$1" | tar -x -C "$2" --exclude="dev/*"', "sh", container, join(staging, "rootfs")]);
    } finally {
      spawnSync("docker", ["rm", container]);
    }
    renameSync(staging, folder);
  }
  const top = work.split("/")[1];
  if (SYSTEM.has(top)) throw new Error(`the work folder ${work} sits under /${top}, which the sandbox cannot cover`);
  const tools = join(work, "tools-7.1");
  mkdirSync(tools, { recursive: true });
  for (const tool of ["ffmpeg", "ffprobe"]) {
    writeFileSync(
      join(tools, tool),
      [
        "#!/usr/bin/env bash",
        "keep=()",
        'for name in MESA_SHADER_CACHE_DIR MESA_SHADER_CACHE_MAX_SIZE; do [[ -n "${!name:-}" ]] && keep+=(--setenv "$name" "${!name}"); done',
        `exec ${bwrap} --die-with-parent --ro-bind ${join(folder, "rootfs")} / --dev-bind /dev /dev --proc /proc --ro-bind /sys /sys \\`,
        `  --tmpfs /tmp ${top === "tmp" ? "" : `--tmpfs /${top} `}--bind ${work} ${work} --clearenv --setenv PATH /usr/bin:/bin "\${keep[@]}" \\`,
        `  --chdir ${work} /usr/bin/${tool} "$@"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
  }
  return { dir: tools, image: flags.image, imageId: id, revision };
};

const tools = {
  "7.1": choice.builds.includes("7.1") ? imageTools() : undefined,
  9: { dir: ffmpeg9 },
};

const versionOf = (dir) => run(join(dir, "ffmpeg"), ["-hide_banner", "-version"]).split("\n")[0];

// ------------------------------------------------------------------------------------------ source

/**
 * The checkout whose service plans the encodes: a folder, or a revision of this repository checked
 * out once into the work folder with its dependencies installed.
 */
const sourceOf = () => {
  const given = flags.source ?? root;
  if (existsSync(join(given, "apps", "media", "src"))) return resolve(given);
  const revision = run("git", ["-C", root, "rev-parse", "--verify", `${given}^{commit}`]).trim();
  const folder = join(work, `src-${revision.slice(0, 12)}`);
  if (!existsSync(join(folder, "node_modules"))) {
    say(`checking out ${given} (${revision.slice(0, 12)}) into ${folder}`);
    spawnSync("git", ["-C", root, "worktree", "remove", "--force", folder]);
    rmSync(folder, { recursive: true, force: true });
    run("git", ["-C", root, "worktree", "add", "--detach", folder, revision]);
    run("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], { cwd: folder, stdio: ["ignore", "ignore", "pipe"] });
  }
  return folder;
};

const source = sourceOf();
const revision = run("git", ["-C", source, "rev-parse", "HEAD"]).trim();
const dirty = run("git", ["-C", source, "status", "--porcelain", "--untracked-files=no"]).trim() !== "";
const label = flags.label ?? `${revision.slice(0, 12)}${dirty ? "-dirty" : ""}`;
const out = join(resolve(flags.out), label);

// ------------------------------------------------------------------------------------------- clips

const demoImage = readFileSync(join(root, "deploy", "demo-library", "image"), "utf8").trim();

/** SHA-256 of a file's bytes. */
const fileSha = (path) =>
  new Promise((done, failed) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => done(hash.digest("hex")))
      .on("error", failed);
  });

/** The decoded pictures' times of a clip's video, in order, by ffmpeg 9. */
const pictureTimes = (clip) => {
  const times = run(join(ffmpeg9, "ffprobe"), ["-v", "error", "-select_streams", "v:0", "-show_entries", "frame=pts_time", "-of", "csv=p=0", clip])
    .split("\n")
    .filter((line) => line.trim() !== "")
    // A stream with side data ends each line with a comma.
    .map((line) => Number(line.split(",")[0]));
  if (times.length === 0 || !times.every(Number.isFinite)) throw new Error(`${clip}: ffprobe gave no readable picture times`);
  return times;
};

/**
 * Each chosen scene as a clip in the work folder: cut once per demo library version by stream copy
 * from its keyframe with the image's ffmpeg (the library is a data image Docker mounts), read to
 * the keyframe rather than seeked to it (`CUT_RECIPE`), its
 * packets past the first gap in its pictures dropped (`wholeUntil`), checked to decode without an
 * error into pictures a frame apart for its length, kept in the cache, and described by the
 * SHA-256 of its video packets, which says two runs read the same pictures whatever the
 * container's own bytes.
 */
/**
 * What a cut clip depends on besides its scene: the library's version, the image whose ffmpeg cuts
 * it, the build that trims and checks it, and how; a change to any cuts the clips again.
 */
const CUT_RECIPE =
  "read to 0.1 s before the keyframe, stream copy from it into the source's kind of container; packets past the first gap in the pictures dropped, on the cut's own times";

const clipsOf = async () => {
  const imageId = run("docker", ["image", "inspect", "--format", "{{.Id}}", flags.image]).trim();
  const key = [demoImage, imageId, versionOf(ffmpeg9), CUT_RECIPE].join("\n");
  const cut = join(flags.cache, "bench-clips", createHash("sha256").update(key).digest("hex").slice(0, 16));
  mkdirSync(cut, { recursive: true });
  mkdirSync(join(work, "clips"), { recursive: true });
  const clips = {};
  for (const scene of Bench.SCENES.filter((each) => choice.scenes.includes(each.id))) {
    // In the source's own kind of container, so the clip's times are the source's: MP4's exact
    // times for MP4 and QuickTime, Matroska's milliseconds for Matroska.
    const container = scene.file.endsWith(".mkv") ? "mkv" : "mp4";
    const name = `${scene.id}-${scene.start}-${scene.duration}.${container}`;
    if (!existsSync(join(cut, name))) {
      say(`cutting ${scene.id} from ${scene.file} at ${scene.start} s`);
      run("docker", [
        "run", "--rm", "--network", "none", "--user", `${process.getuid()}:${process.getgid()}`,
        "--mount", `type=image,source=${demoImage},target=/library,readonly`, "-v", `${cut}:/out`,
        "--entrypoint", "/usr/bin/ffmpeg", flags.image,
        // Read up to the keyframe, not seeked to: a Matroska file's seek lands on the cue before it,
        // seconds early. The copy starts at the first keyframe after 0.1 s before the scene's.
        "-nostdin", "-v", "error", "-i", `/library/${scene.file}`, "-ss", (scene.start - 0.1).toFixed(6), "-t", (scene.duration + 0.1).toFixed(6),
        "-map", "0:v:0", "-c", "copy", "-map_metadata", "-1", "-map_chapters", "-1", "-avoid_negative_ts", "make_zero",
        "-y", `/out/${name}.partial.${container}`,
      ]);
      const partial = join(cut, `${name}.partial.${container}`);
      const frame = 1 / Number(run(join(ffmpeg9, "ffprobe"), ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=avg_frame_rate", "-of", "csv=p=0", partial]).trim().split("/").reduce((a, b) => a / b));
      const until = Bench.wholeUntil(pictureTimes(partial), frame);
      if (until === undefined) {
        renameSync(partial, join(cut, name));
      } else {
        // On the cut's own times (`-copyts`): a copy otherwise starts them at zero before the filter
        // reads them, and the gap's time no longer matches.
        run(join(ffmpeg9, "ffmpeg"), ["-v", "error", "-copyts", "-i", partial, "-map", "0:v:0", "-c", "copy", "-bsf:v", `noise=drop=gt(pts*tb\\,${(until + frame / 2).toFixed(6)})`, "-y", join(cut, `${name}.whole.${container}`)]);
        rmSync(partial);
        renameSync(join(cut, `${name}.whole.${container}`), join(cut, name));
      }
    }
    const clip = join(work, "clips", name);
    copyFileSync(join(cut, name), clip);
    const decoded = spawnSync(join(ffmpeg9, "ffmpeg"), ["-v", "error", "-i", clip, "-map", "0:v:0", "-f", "null", "-"], { encoding: "utf8" });
    const times = pictureTimes(clip);
    const span = times.at(-1) - times[0];
    const rate = (times.length - 1) / span;
    if (decoded.status !== 0 || decoded.stderr.trim() !== "") throw new Error(`${scene.id}: the clip does not decode cleanly: ${decoded.stderr.trim().split("\n")[0]}`);
    if (Bench.wholeUntil(times, 1 / rate) !== undefined || Math.abs(span - scene.duration) > 0.5) {
      throw new Error(`${scene.id}: the clip's ${times.length} pictures span ${span.toFixed(3)} s with a gap, or not the scene's ${scene.duration} s`);
    }
    const packets = run(join(ffmpeg9, "ffmpeg"), ["-v", "error", "-i", clip, "-map", "0:v:0", "-c", "copy", "-f", "hash", "-hash", "sha256", "-"]).trim();
    clips[scene.id] = { path: clip, packets: packets.replace(/^SHA256=/, ""), frames: times.length, ...scene };
  }
  return clips;
};

// ------------------------------------------------------------------------------------------ plan

/** The environment the service gives its tools, as MediaTools and the NixOS module set it. */
const toolEnvironment = (dataDir) => ({
  PATH: process.env.PATH,
  ...(existsSync("/run/opengl-driver/lib")
    ? { LIBVA_DRIVERS_PATH: "/run/opengl-driver/lib/dri", ONEVPL_SEARCH_PATH: "/run/opengl-driver/lib" }
    : {}),
  MESA_SHADER_CACHE_DIR: join(dataDir, "mesa-shader-cache"),
  MESA_SHADER_CACHE_MAX_SIZE: "64M",
});

const planAll = async (clips) => {
  const service = await loadService(source);
  const plans = new Map();
  const inventories = {};
  for (const build of choice.builds) {
    const dataDir = join(work, `data-${build}`);
    mkdirSync(dataDir, { recursive: true });
    Object.assign(process.env, toolEnvironment(dataDir));
    for (const path of choice.paths) {
      say(`planning ${build} ${path}`);
      const planner = await plannerFor(service, {
        ffmpeg: join(tools[build].dir, "ffmpeg"),
        ffprobe: join(tools[build].dir, "ffprobe"),
        hardware: Bench.PATHS[path],
        dataDir,
        device: flags.device,
      });
      try {
        for (const codec of choice.codecs) {
          for (const size of choice.sizes) {
            for (const scene of choice.scenes) {
              const testCase = { build, path, codec, size, scene };
              const clip = clips[scene];
              const stat = statSync(clip.path);
              plans.set(
                Bench.caseId(testCase),
                await planner.plan({
                  clip: clip.path,
                  codec,
                  maxHeight: size,
                  sizeBytes: stat.size,
                  modifiedAtMs: Math.round(stat.mtimeMs),
                  outputDirectory: join(work, "runs", Bench.caseId(testCase)),
                }),
              );
            }
          }
        }
        inventories[`${build} ${path}`] = await planner.describe();
      } finally {
        await planner.close();
      }
    }
  }
  return { plans, inventories };
};

// ------------------------------------------------------------------------------------------- run

const childrenOf = (pid) => {
  try {
    return readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim().split(/\s+/).filter(Boolean).map(Number);
  } catch {
    return [];
  }
};

/** The ffmpeg process under `pid`, however many wrappers start it. */
const ffmpegUnder = (pid) => {
  const queue = [pid];
  while (queue.length > 0) {
    const next = queue.shift();
    try {
      if (readFileSync(`/proc/${next}/comm`, "utf8").trim() === "ffmpeg") return next;
    } catch {
      continue;
    }
    queue.push(...childrenOf(next));
  }
  return undefined;
};

const fdinfoOf = (pid) => {
  try {
    return readdirSync(`/proc/${pid}/fdinfo`).flatMap((fd) => {
      try {
        const text = readFileSync(`/proc/${pid}/fdinfo/${fd}`, "utf8");
        return text.includes("drm-client-id") ? [text] : [];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
};

const FRAGMENT = /^f(\d+)\.m4s$/;

/**
 * How long a run may go without its first fragment before it is stopped and fails, the time the
 * service waits for a stream's first segment (`START_WAIT` in `stream-sessions.ts`); and how long
 * any run may take in all.
 */
const FIRST_FRAGMENT_WAIT_SECONDS = 20;
const RUN_WAIT_SECONDS = 300;

/**
 * One run of `args` with `build`'s ffmpeg, through bash so `times` counts its CPU: how long it
 * took, when its first fragment landed in `outputDirectory`, its CPU seconds, and its GPU engine
 * time, read from its DRM descriptors every 25 ms while it runs. A run with no fragment by
 * `FIRST_FRAGMENT_WAIT_SECONDS`, or still going at `RUN_WAIT_SECONDS`, is killed and fails.
 */
const runOnce = async (build, args, outputDirectory, dataDir) => {
  rmSync(outputDirectory, { recursive: true, force: true });
  mkdirSync(outputDirectory, { recursive: true });
  const begin = performance.now();
  const child = spawn("bash", ["-c", '"$@"; status=$?; times >&3; exit $status', "bash", join(tools[build].dir, "ffmpeg"), ...args], {
    env: toolEnvironment(dataDir),
    stdio: ["ignore", "ignore", "pipe", "pipe"],
  });
  let stderr = "";
  let times = "";
  child.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(-8192)));
  child.stdio[3].on("data", (chunk) => (times += chunk));
  const exited = new Promise((done) => child.on("close", (code, signal) => done({ code, signal })));
  let firstFragment;
  const readings = [];
  let finished;
  let stopped;
  exited.then((result) => (finished = result));
  while (finished === undefined) {
    const elapsed = (performance.now() - begin) / 1000;
    if (firstFragment === undefined && readdirSync(outputDirectory).some((name) => FRAGMENT.test(name))) {
      firstFragment = elapsed;
    }
    if (stopped === undefined && firstFragment === undefined && elapsed > FIRST_FRAGMENT_WAIT_SECONDS) {
      stopped = `no fragment in ${FIRST_FRAGMENT_WAIT_SECONDS} s`;
    } else if (stopped === undefined && elapsed > RUN_WAIT_SECONDS) {
      stopped = `still running at ${RUN_WAIT_SECONDS} s`;
    }
    if (stopped !== undefined) {
      // ffmpeg ignores the signal it is sent while an encoder holds its threads.
      const pid = ffmpegUnder(child.pid);
      if (pid !== undefined) process.kill(pid, "SIGKILL");
      child.kill("SIGKILL");
    }
    const pid = ffmpegUnder(child.pid);
    if (pid !== undefined) readings.push(Bench.readFdinfo(fdinfoOf(pid)));
    await sleep(25);
  }
  const wallSeconds = (performance.now() - begin) / 1000;
  const failed =
    stopped !== undefined
      ? `failed: ${stopped}`
      : finished.code === 0
        ? undefined
        : `failed: ${finished.code ?? finished.signal}: ${stderr.trim().split("\n").at(-1) ?? ""}`;
  return {
    wallSeconds,
    firstFragmentSeconds: firstFragment,
    cpu: Bench.parseTimes(times),
    engines: Bench.engineTotals(readings),
    failed,
  };
};

const median = (values) => {
  const sorted = values.filter(Number.isFinite).toSorted((left, right) => left - right);
  return sorted.length === 0 ? Number.NaN : sorted[Math.floor((sorted.length - 1) / 2)];
};

/** The output as one MP4: the init segment and every fragment in order. */
const joinFragments = (outputDirectory) => {
  const fragments = readdirSync(outputDirectory)
    .filter((name) => FRAGMENT.test(name))
    .toSorted((left, right) => Number(FRAGMENT.exec(left)[1]) - Number(FRAGMENT.exec(right)[1]));
  const joined = join(outputDirectory, "out.mp4");
  writeFileSync(joined, Buffer.concat(["init.mp4", ...fragments].map((name) => readFileSync(join(outputDirectory, name)))));
  return joined;
};

const measure = async (testCase, plan) => {
  const outputDirectory = join(work, "runs", Bench.caseId(testCase));
  const dataDir = join(work, `data-${testCase.build}`);
  const runs = [];
  let sha;
  let deterministic = true;
  for (let index = 0; index < repeat; index += 1) {
    const result = await runOnce(testCase.build, plan.args, outputDirectory, dataDir);
    if (result.failed !== undefined) return { status: result.failed, duration: plan.duration };
    const joined = joinFragments(outputDirectory);
    const digest = await fileSha(joined);
    if (sha === undefined) {
      sha = digest;
      renameSync(joined, `${outputDirectory}.mp4`);
    } else if (digest !== sha) {
      deterministic = false;
    }
    runs.push(result);
  }
  const packets = Bench.parsePackets(
    run(join(ffmpeg9, "ffprobe"), ["-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time,size,flags", "-of", "csv=p=0", `${outputDirectory}.mp4`]),
  );
  if (!flags.keep) rmSync(outputDirectory, { recursive: true, force: true });
  const totals = (pick) => {
    const engines = {};
    for (const name of new Set(runs.flatMap((each) => Object.keys(each.engines)))) engines[name] = median(runs.map((each) => pick(each)[name] ?? 0));
    return engines;
  };
  return {
    status: deterministic ? "ok" : "ok-nondeterministic",
    duration: plan.duration,
    wallSeconds: median(runs.map((each) => each.wallSeconds)),
    firstFragmentSeconds: median(runs.map((each) => each.firstFragmentSeconds)),
    cpu: { user: median(runs.map((each) => each.cpu?.user)), system: median(runs.map((each) => each.cpu?.system)) },
    engines: totals((each) => each.engines),
    packets: packets.length,
    frames: packets.length,
    segments: Bench.segmentBytes(packets, plan.starts, plan.end),
    keys: Bench.keyframesAt(packets, plan.starts, 1 / (plan.frameRate ?? 24)),
    sha,
  };
};

// ------------------------------------------------------------------------------------------ score

const VMAF_MODEL = "vmaf_v0.6.1";

/**
 * VMAF and SSIM of an output against its scene: the scene decoded and scaled to the output's size
 * (bicubic), tone-mapped as the CPU path maps HDR (Hable, through zscale) for an HDR scene, and the
 * output decoded, picture by picture in order. Both are restamped by their place (`setpts=N`):
 * the clips' times are Matroska's milliseconds and an output's can be exact, and paired by time a
 * picture a third of a millisecond later than its match is compared with the one before it. The
 * caller checks that the output holds as many pictures as the scene, which makes the order right.
 */
const score = async (testCase, plan, clip) => {
  const output = join(work, "runs", `${Bench.caseId(testCase)}.mp4`);
  const vmafLog = `${output}.vmaf.json`;
  const ssimLog = `${output}.ssim.txt`;
  const restamp = `setpts=N/(${plan.frameRate ?? 24}*TB)`;
  const reference = [
    `scale=${plan.width}:${plan.height}:flags=bicubic`,
    ...(clip.hdr
      ? ["zscale=t=linear:npl=100", "format=gbrpf32le", "zscale=p=bt709", "tonemap=tonemap=hable:desat=0", "zscale=t=bt709:m=bt709:r=tv"]
      : []),
    "format=yuv420p",
    restamp,
  ].join(",");
  const graph = [
    `[0:v]format=yuv420p,${restamp},split[d1][d2]`,
    `[1:v]${reference},split[r1][r2]`,
    `[d1][r1]libvmaf=model=version=${VMAF_MODEL}:n_threads=4:log_fmt=json:log_path=${vmafLog}[v]`,
    `[d2][r2]ssim=stats_file=${ssimLog}[s]`,
  ].join(";");
  await new Promise((done, failed) => {
    const child = spawn(join(ffmpeg9, "ffmpeg"), ["-nostdin", "-v", "error", "-i", output, "-i", clip.path, "-filter_complex", graph, "-map", "[v]", "-map", "[s]", "-f", "null", "-"], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => (code === 0 ? done() : failed(new Error(`scoring ${Bench.caseId(testCase)} failed: ${stderr.trim().split("\n").at(-1)}`))));
  });
  const vmaf = Bench.parseVmaf(readFileSync(vmafLog, "utf8"));
  const ssim = Bench.parseSsim(readFileSync(ssimLog, "utf8"));
  if (!flags.keep) for (const file of [output, vmafLog, ssimLog]) rmSync(file, { force: true });
  return { vmaf, ssim };
};

const pool = async (items, jobs, work) => {
  const results = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(jobs, items.length) }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        results[index] = await work(items[index]);
      }
    }),
  );
  return results;
};

// ------------------------------------------------------------------------------------------- main

mkdirSync(work, { recursive: true });
const clips = await clipsOf();
const { plans, inventories } = await planAll(clips);
const cases = Bench.casesOf(choice);

say(`running ${cases.length} encodes, ${repeat} time${repeat === 1 ? "" : "s"} each`);
const measured = new Map();
for (const [index, testCase] of cases.entries()) {
  const plan = plans.get(Bench.caseId(testCase));
  if (plan?.args === undefined) {
    measured.set(Bench.caseId(testCase), { status: `refused: ${plan?.refused ?? "no plan"}`, duration: clips[testCase.scene].duration });
    continue;
  }
  measured.set(Bench.caseId(testCase), await measure(testCase, plan));
  if ((index + 1) % 10 === 0) say(`ran ${index + 1} of ${cases.length}`);
}
const loadAfterRuns = loadavg();

say(`scoring with ${flags.jobs} at a time`);
await pool(
  cases.filter((testCase) => measured.get(Bench.caseId(testCase)).sha !== undefined),
  Number(flags.jobs),
  async (testCase) => {
    const id = Bench.caseId(testCase);
    try {
      const scores = await score(testCase, plans.get(id), clips[testCase.scene]);
      const entry = measured.get(id);
      const frames = scores.vmaf?.frames;
      const scene = clips[testCase.scene].frames;
      const status =
        frames === undefined
          ? "failed: VMAF measured no frames"
          : entry.frames !== scene
            ? `failed: the output holds ${entry.frames} pictures of the scene's ${scene}`
            : frames !== entry.frames
              ? `failed: VMAF compared ${frames} pictures of ${entry.frames}`
              : entry.status;
      measured.set(id, { ...entry, ...scores, status });
    } catch (error) {
      measured.set(id, { ...measured.get(id), status: `failed: ${error.message}` });
    }
  },
);

const rows = cases.map((testCase) => {
  const id = Bench.caseId(testCase);
  const plan = plans.get(id);
  return Bench.resultRow(testCase, plan?.args === undefined ? undefined : plan, measured.get(id));
});

const environment = {
  label,
  date: new Date(started).toISOString(),
  elapsedSeconds: Math.round((Date.now() - started) / 1000),
  source: { path: source, revision, dirty },
  host: { cpu: cpus()[0]?.model, threads: cpus().length, kernel: release() },
  load: { start: loadStart, afterRuns: loadAfterRuns, end: loadavg() },
  repeat,
  builds: Object.fromEntries(
    choice.builds.map((build) => [build, { ...tools[build], version: versionOf(tools[build].dir) }]),
  ),
  scorer: { ffmpeg: join(ffmpeg9, "ffmpeg"), version: versionOf(ffmpeg9), vmafModel: VMAF_MODEL },
  devices: inventories,
  scenes: Object.values(clips).map(({ path, ...scene }) => scene),
};

mkdirSync(out, { recursive: true });
writeFileSync(join(out, "results.tsv"), Bench.toTsv(rows));
writeFileSync(
  join(out, "results.json"),
  `${JSON.stringify({ environment, rows, plans: Object.fromEntries([...plans].map(([id, plan]) => [id, { ...plan, args: plan.args?.join(" ") }])) }, null, 2)}\n`,
);
writeFileSync(
  join(out, "results.md"),
  [
    `# Transcode benchmark: ${label}`,
    "",
    `Source ${revision.slice(0, 12)}${dirty ? " (uncommitted changes)" : ""}, ${environment.date}, ${environment.elapsedSeconds} s.`,
    `Load average at start ${loadStart}, after the encodes ${loadAfterRuns}, at the end ${environment.load.end}.`,
    ...choice.builds.map((build) => `- ${build}: ${environment.builds[build].version}${build === "7.1" ? ` (${flags.image}, ${tools["7.1"].revision.slice(0, 12)})` : ""}`),
    `- scorer: ${environment.scorer.version}, ${VMAF_MODEL}`,
    "",
    Bench.summaryMarkdown(rows),
    "",
    Bench.rowsMarkdown(rows),
    "",
  ].join("\n"),
);
writeFileSync(join(out, "done"), `${new Date().toISOString()}\n`);
say(`wrote ${join(out, "results.md")}`);
process.stdout.write(`${Bench.summaryMarkdown(rows)}\n`);
