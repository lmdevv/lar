#!/usr/bin/env node
// Runs the transcode benchmark (transcode-bench.mjs holds its table): cuts the scenes from the demo
// library and checks every picture against it (transcode-bench-clips.mjs), plans each encode with
// the media service's own code on each ffmpeg build (transcode-bench-plan.mjs), runs the service's
// ffmpeg arguments one at a time while it reads the encode's own time and CPU, its GPU engine time,
// and when its first fragment lands, then scores every output against its scene with one scorer
// (VMAF and SSIM from that ffmpeg-full 9) and checks each picture was paired
// with its own. It writes the table as rows complete, so a failure late in a run keeps the rows
// before it. verify-media.sh passes --root, --out, and --work.
//
//   transcode-bench-run.mjs --root DIR --out DIR --work DIR [--label L] [--source DIR|REV]
//     [--image IMG] [--ffmpeg9 DIR] [--builds 7.1,9] [--paths cpu,qsv,vaapi] [--codecs h264,hevc,av1]
//     [--sizes 480,720,1080] [--scenes ID,...] [--repeat N] [--jobs N] [--device NODE] [--keep]
//     [--library DIR] [--scene-table FILE]
//   transcode-bench-run.mjs compare BEFORE AFTER     (result folders, or labels under --out)
//
// --library reads the scenes' files from a folder with ffmpeg 9 instead of the demo library image,
// and --scene-table takes the scenes from a JSON file in `SCENES`' form; the tests run it so.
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
  watch,
  writeFileSync,
} from "node:fs";
import { availableParallelism, cpus, homedir, release } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

import * as Bench from "./transcode-bench.mjs";
import * as Clips from "./transcode-bench-clips.mjs";
import { loadService, plannerFor } from "./transcode-bench-plan.mjs";

const say = (message) => process.stderr.write(`transcode-bench: ${message}\n`);
const fail = (message) => {
  say(message);
  process.exit(1);
};

const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 1 << 28, ...options });
  if (result.status !== 0) {
    const reason = result.error?.message ?? (result.stderr ?? "").trim().split("\n").at(-1);
    throw new Error(`${command} ${args.slice(0, 3).join(" ")} failed (${result.status ?? result.signal}): ${reason}`);
  }
  return result.stdout;
};

const loadavg = () => readFileSync("/proc/loadavg", "utf8").split(" ").slice(0, 3).join(" ");
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

// ------------------------------------------------------------------------------------------ compare

if (process.argv[2] === "compare") {
  const { values, positionals } = parseArgs({ args: process.argv.slice(3), allowPositionals: true, options: { out: { type: "string" } } });
  const folder = (name) => (existsSync(join(name, "results.json")) ? name : join(values.out ?? ".", name));
  const [before, after] = positionals.map((name) => JSON.parse(readFileSync(join(folder(name), "results.json"), "utf8")));
  if (before === undefined || after === undefined) fail("compare needs two result folders or labels");
  const problems = Bench.incomparable(before.environment, after.environment);
  if (problems.length > 0) fail(`these runs do not compare:\n${problems.map((problem) => `- ${problem}`).join("\n")}`);
  const changed = Bench.changedEncodes(before.rows, after.rows);
  process.stdout.write(`${Bench.compareMarkdown(before.rows, after.rows)}\n\n${changed.length} of ${after.rows.length} encodes changed bytes.\n`);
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
    library: { type: "string" },
    "scene-table": { type: "string" },
  },
});

for (const name of ["root", "out", "work"]) if (flags[name] === undefined) fail(`--${name} is required`);

const root = resolve(flags.root);
const work = resolve(flags.work);
const cache = resolve(flags.cache);

// The folders go into a sandbox's script and into the scorer's filter graph, whose syntax a space,
// a quote, a colon, or a comma would break.
for (const [name, folder] of [["work", work], ["out", resolve(flags.out)], ["cache", cache]]) {
  if (!/^[\w./+@-]+$/.test(folder)) fail(`--${name} ${folder}: use a path of letters, digits, and . / _ + @ - only`);
}

// The service's temporary folders (a probe's readback among them) go under the work folder, which
// the image's ffmpeg sees in its sandbox, as it shares the service's /tmp in the image.
mkdirSync(join(work, "tmp"), { recursive: true });
process.env.TMPDIR = join(work, "tmp");

const scenes = flags["scene-table"] === undefined ? Bench.SCENES : JSON.parse(readFileSync(flags["scene-table"], "utf8"));
const settings = (() => {
  try {
    return {
      builds: Bench.pick(flags.builds, Bench.BUILDS, "build"),
      paths: Bench.pick(flags.paths, Object.keys(Bench.PATHS), "path"),
      codecs: Bench.pick(flags.codecs, Bench.CODECS, "codec"),
      sizes: Bench.pick(flags.sizes, Bench.SIZES, "size"),
      scenes: Bench.pick(flags.scenes, scenes.map((scene) => scene.id), "scene"),
      repeat: Bench.positiveInteger(flags.repeat, "repeat"),
      jobs: Bench.positiveInteger(flags.jobs, "jobs"),
    };
  } catch (error) {
    return fail(error.message);
  }
})();
const { repeat } = settings;
const chosen = scenes.filter((scene) => settings.scenes.includes(scene.id));
const started = Date.now();
const loadStart = loadavg();

// -------------------------------------------------------------------------------------- cleanup

const cleanups = [];
let cleaned = false;
const cleanUp = () => {
  if (cleaned) return;
  cleaned = true;
  for (const cleanup of cleanups.toReversed()) {
    try {
      cleanup();
    } catch (error) {
      say(`cleaning up: ${error.message}`);
    }
  }
};
process.on("exit", cleanUp);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    cleanUp();
    process.exit(128 + ({ SIGINT: 2, SIGTERM: 15, SIGHUP: 1 })[signal]);
  });
}

// ------------------------------------------------------------------------------------------ source

/**
 * The checkout whose service plans the encodes: a folder, or a revision of this repository checked
 * out into the work folder with its dependencies installed, removed again at the end unless
 * --keep.
 */
const sourceOf = () => {
  const given = flags.source ?? root;
  if (existsSync(join(given, "apps", "media", "src"))) return resolve(given);
  const revision = run("git", ["-C", root, "rev-parse", "--verify", `${given}^{commit}`]).trim();
  const folder = join(work, `src-${revision.slice(0, 12)}`);
  if (!existsSync(join(folder, "node_modules"))) {
    spawnSync("git", ["-C", root, "worktree", "remove", "--force", folder]);
    rmSync(folder, { recursive: true, force: true });
    say(`checking out ${given} (${revision.slice(0, 12)}) into ${folder}`);
    run("git", ["-C", root, "worktree", "add", "--detach", folder, revision]);
    run("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], { cwd: folder, stdio: ["ignore", "ignore", "pipe"] });
  }
  if (!flags.keep) cleanups.push(() => spawnSync("git", ["-C", root, "worktree", "remove", "--force", folder]));
  return folder;
};

mkdirSync(work, { recursive: true });
const source = sourceOf();
const revision = run("git", ["-C", source, "rev-parse", "HEAD"]).trim();
const dirty = run("git", ["-C", source, "status", "--porcelain", "--untracked-files=no"]).trim() !== "";
const tool = {
  revision: run("git", ["-C", root, "rev-parse", "HEAD"]).trim(),
  dirty: run("git", ["-C", root, "status", "--porcelain", "--", ".agents/skills/verify-media/scripts"]).trim() !== "",
};
const label = flags.label ?? `${revision.slice(0, 12)}${dirty ? "-dirty" : ""}`;
const out = join(resolve(flags.out), label);
const service = await loadService(source);

// ------------------------------------------------------------------------------------------- tools

/** `text` as one word of a bash script. */
const shellWord = (text) => `'${String(text).replaceAll("'", "'\\''")}'`;

const nixOut = (args) => run("nix", ["build", "--no-link", "--print-out-paths", ...args]).trim().split("\n")[0];

// The ffmpeg-full of the repository's own nixpkgs, which CI and the dev shell use.
// ffmpeg 9 as the NixOS module runs it by default (`ffmpegPackage`, the system's nixpkgs'
// ffmpeg-full), unless --ffmpeg9 names another: the repository's own nixpkgs may pin another release,
// whose libplacebo can fail where the server's does not.
const ffmpeg9 = resolve(flags.ffmpeg9 ?? join(nixOut(["nixpkgs#ffmpeg-full.bin"]), "bin"));
const commandPath = (name) => spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();
const setpriv = commandPath("setpriv") || fail("setpriv (util-linux) is needed to end ffmpeg 9 with the tool");

/** Paths a sandbox's tmpfs may not cover, as the image's own system folders sit there. */
const SYSTEM = new Set(["usr", "etc", "bin", "sbin", "lib", "lib64", "opt", "var", "dev", "proc", "sys"]);

const writeTool = (folder, name, lines) =>
  writeFileSync(join(folder, name), ["#!/usr/bin/env bash", ...lines, ""].join("\n"), { mode: 0o755 });

/**
 * The image's ffmpeg 7.1 as host commands: its root filesystem, exported once per image into the
 * cache, run with bubblewrap, so each run is a child of this process whose time it reads, and ends
 * with it. The sandbox sees the GPU's /dev/dri and a minimal /dev, and shares only the work
 * folder, at the same path. The tools get the environment the service in the image gives them:
 * what `toolEnvironment` picks from the image's own, and Mesa's shader cache, which the service
 * sets per run.
 */
const imageTools = () => {
  const bwrap = commandPath("bwrap") || join(nixOut(["nixpkgs#bubblewrap"]), "bin/bwrap");
  const id = run("docker", ["image", "inspect", "--format", "{{.Id}}", flags.image]).trim().replace("sha256:", "");
  const revisionLabel = run("docker", ["image", "inspect", "--format", '{{index .Config.Labels "org.opencontainers.image.revision"}}', flags.image]).trim();
  const imageEnvironment = Object.fromEntries(
    JSON.parse(run("docker", ["image", "inspect", "--format", "{{json .Config.Env}}", flags.image])).map((entry) => [
      entry.slice(0, entry.indexOf("=")),
      entry.slice(entry.indexOf("=") + 1),
    ]),
  );
  const folder = join(cache, "ffmpeg-image", id.slice(0, 16));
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
  const environment = Object.entries(service.tools.toolEnvironment(imageEnvironment)).flatMap(([name, value]) => ["--setenv", name, value]);
  for (const name of ["ffmpeg", "ffprobe"]) {
    writeTool(tools, name, [
      "keep=()",
      'for name in MESA_SHADER_CACHE_DIR MESA_SHADER_CACHE_MAX_SIZE; do [[ -n "${!name:-}" ]] && keep+=(--setenv "$name" "${!name}"); done',
      [
        "exec",
        shellWord(bwrap),
        "--die-with-parent --ro-bind",
        shellWord(join(folder, "rootfs")),
        "/ --dev /dev",
        ...(existsSync("/dev/dri") ? ["--dev-bind /dev/dri /dev/dri"] : []),
        "--proc /proc --ro-bind /sys /sys --tmpfs /tmp",
        ...(top === "tmp" ? [] : [`--tmpfs ${shellWord(`/${top}`)}`]),
        "--bind",
        shellWord(work),
        shellWord(work),
        "--clearenv",
        ...environment.map(shellWord),
        '"${keep[@]}" --chdir',
        shellWord(work),
        shellWord(`/usr/bin/${name}`),
        '"$@"',
      ].join(" "),
    ]);
  }
  return { dir: tools, image: flags.image, imageId: id, revision: revisionLabel };
};

/** ffmpeg 9 as host commands that end with this process (`setpriv --pdeathsig`). */
const hostTools = () => {
  const tools = join(work, "tools-9");
  mkdirSync(tools, { recursive: true });
  for (const name of ["ffmpeg", "ffprobe"]) {
    writeTool(tools, name, [`exec ${shellWord(setpriv)} --pdeathsig KILL -- ${shellWord(join(ffmpeg9, name))} "$@"`]);
  }
  return { dir: tools, store: ffmpeg9, from: flags.ffmpeg9 === undefined ? "the system's nixpkgs, the NixOS module's default" : "--ffmpeg9" };
};

const nine = hostTools();
const tools = { "7.1": settings.builds.includes("7.1") ? imageTools() : undefined, 9: nine };
const ffmpegOf = (build) => join(tools[build].dir, "ffmpeg");
const ffprobe9 = join(nine.dir, "ffprobe");
const ffmpeg9Tool = join(nine.dir, "ffmpeg");

const versionOf = (build) => run(ffmpegOf(build), ["-hide_banner", "-version"]).split("\n")[0];

/**
 * How long a build takes to start and exit doing nothing (`-version`), the median of five: what
 * the time to the first fragment holds besides the encode's own start.
 */
const startupOf = (build) =>
  Bench.median(
    Array.from({ length: 5 }, () => {
      const begin = performance.now();
      run(ffmpegOf(build), ["-hide_banner", "-version"]);
      return (performance.now() - begin) / 1000;
    }),
  );

// The scorer needs libvmaf and the tone map's filters before any encode is worth running.
const scorerFilters = run(ffmpeg9Tool, ["-hide_banner", "-filters"]);
for (const filter of ["libvmaf", "ssim", "zscale", "tonemap", "settb"]) {
  if (!new RegExp(`^ \\S+ ${filter} `, "m").test(scorerFilters)) fail(`the scorer ${ffmpeg9} has no ${filter} filter`);
}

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

/** What a cut clip depends on besides its scene; a change to it cuts the clips again. */
const CUT_RECIPE =
  "whole groups of pictures by decode time on the file's own clock (cutPlan, cutArgs); every picture's hash checked against the library's (pictureHashArgs)";

/** The library the scenes come from: the demo library image, or a folder (`--library`). */
const libraryId = flags.library === undefined ? demoImage : `folder ${resolve(flags.library)}`;

/** The library's containers still running, removed if the tool ends first. */
const containers = new Set();
cleanups.push(() => {
  for (const container of containers) spawnSync("docker", ["rm", "--force", container], { stdio: "ignore" });
});

/**
 * Where the scenes' files are read and with which ffmpeg: the demo library image, mounted by
 * Docker into a run of the 7.1 image (a data image is no folder), or a folder read by ffmpeg 9.
 * `file` and `out` give a path as that ffmpeg sees it, with clips written to `cut`; `run` runs one
 * of its tools.
 */
const librarian = (cut) => {
  if (flags.library !== undefined) {
    const folder = resolve(flags.library);
    return {
      file: (scene) => join(folder, scene.file),
      out: (name) => join(cut, name),
      run: (name, args) => run(join(nine.dir, name), args),
      cutBy: versionOf(9),
    };
  }
  let count = 0;
  return {
    cutBy: `the ffmpeg of ${flags.image}`,
    file: (scene) => `/library/${scene.file}`,
    out: (name) => `/out/${name}`,
    run: (name, args) => {
      count += 1;
      const container = `media-verify-bench-${process.pid}-${count}`;
      containers.add(container);
      try {
        return run("docker", [
          "run", "--rm", "--name", container, "--network", "none", "--user", `${process.getuid()}:${process.getgid()}`,
          "--mount", `type=image,source=${demoImage},target=/library,readonly`, "-v", `${cut}:/out`,
          "--entrypoint", `/usr/bin/${name}`, flags.image, ...args,
        ]);
      } finally {
        containers.delete(container);
      }
    },
  };
};

/**
 * One scene cut into `cut` as `name`, unless an earlier run cut it: the packets around it listed,
 * whole groups planned (`cutPlan`), copied (`cutArgs`), and each of the clip's pictures checked
 * against the library file's own from the scene's start, by one decoder, before the clip is kept
 * with what was planned.
 */
const cutScene = (library, cut, scene, name) => {
  if (existsSync(join(cut, `${name}.json`))) return JSON.parse(readFileSync(join(cut, `${name}.json`), "utf8"));
  say(`cutting ${scene.id} from ${scene.file} at ${scene.start} s`);
  const listed = library.run("ffprobe", [
    "-v", "error", "-select_streams", "v:0", "-read_intervals", `${Math.max(0, scene.start - 10).toFixed(6)}%${(scene.start + scene.duration + 10).toFixed(6)}`,
    "-show_entries", "packet=pts_time,dts_time,flags", "-of", "csv=p=0", library.file(scene),
  ]);
  const plan = Clips.cutPlan(Clips.parseCutPackets(listed), scene.start, scene.duration);
  const partial = `partial-${name}`;
  library.run("ffmpeg", Clips.cutArgs(library.file(scene), plan, library.out(partial)));
  const clipHashes = Clips.parseHashes(library.run("ffmpeg", Clips.pictureHashArgs(library.out(partial))));
  const sourceHashes = Clips.parseHashes(library.run("ffmpeg", Clips.pictureHashArgs(library.file(scene), plan.start, plan.pictures)));
  const difference = Clips.firstDifference(clipHashes, sourceHashes);
  if (clipHashes.length !== plan.pictures || difference !== undefined) {
    rmSync(join(cut, partial), { force: true });
    throw new Error(
      `the clip's ${clipHashes.length} pictures are not the source's ${plan.pictures} from ${plan.start} s` +
        (difference === undefined ? "" : `: picture ${difference.index} differs`),
    );
  }
  const record = { plan, pictureSha: sha256(clipHashes.join("\n")) };
  renameSync(join(cut, partial), join(cut, name));
  writeFileSync(join(cut, `${name}.json`), `${JSON.stringify(record, null, 2)}\n`);
  return record;
};

/**
 * Each chosen scene as a clip in the work folder, cut once per library and recipe into the cache
 * (`cutScene`), in the source's own kind of container (MP4's exact times for MP4 and QuickTime,
 * Matroska's milliseconds for Matroska), and checked to decode without an error by the scorer's
 * ffmpeg. A scene that cannot be cut is kept with why, and its rows fail with it.
 */
const clipsOf = () => {
  const key = [libraryId, flags.library === undefined ? tools["7.1"]?.imageId ?? flags.image : versionOf(9), CUT_RECIPE].join("\n");
  const cut = join(cache, "bench-clips", sha256(key).slice(0, 16));
  mkdirSync(cut, { recursive: true });
  mkdirSync(join(work, "clips"), { recursive: true });
  const reader = librarian(cut);
  const clips = {};
  for (const scene of chosen) {
    try {
      const container = scene.file.endsWith(".mkv") ? "mkv" : "mp4";
      const name = `${scene.id}-${scene.start}-${scene.duration}.${container}`;
      const { plan, pictureSha } = cutScene(reader, cut, scene, name);
      const clip = join(work, "clips", name);
      copyFileSync(join(cut, name), clip);
      // What the cut wrote, which the picture hash does not see: its bytes and its first picture's
      // time, both of which the ffmpeg that cut it sets and the keyframes and bitrate follow.
      const fileSha = createHash("sha256").update(readFileSync(clip)).digest("hex");
      const [width, height] = run(ffprobe9, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", clip])
        .trim()
        .split(",")
        .map(Number);
      const firstTime = Number(
        run(ffprobe9, ["-v", "error", "-select_streams", "v:0", "-read_intervals", "%+#16", "-show_entries", "frame=pts_time", "-of", "csv=p=0", clip]).split("\n")[0],
      );
      const decoded = spawnSync(ffmpeg9Tool, ["-v", "error", "-i", clip, "-map", "0:v:0", "-f", "null", "-"], { encoding: "utf8" });
      if (decoded.status !== 0 || decoded.stderr.trim() !== "") throw new Error(`the clip does not decode cleanly: ${decoded.stderr.trim().split("\n")[0]}`);
      clips[scene.id] = {
        ...scene,
        path: clip,
        width,
        height,
        pictures: plan.pictures,
        seconds: plan.end - plan.start,
        pictureSha,
        fileSha,
        firstTime,
        cutBy: reader.cutBy,
      };
    } catch (error) {
      say(`${scene.id}: ${error.message}`);
      clips[scene.id] = { ...scene, failed: error.message };
    }
  }
  return clips;
};

// ------------------------------------------------------------------------------------------ plan

// The NixOS module gives the service the driver paths; a shell on NixOS may not have them.
if (existsSync("/run/opengl-driver/lib")) {
  process.env.LIBVA_DRIVERS_PATH ??= "/run/opengl-driver/lib/dri";
  process.env.ONEVPL_SEARCH_PATH ??= "/run/opengl-driver/lib";
}

/**
 * The environment a run gets, as the service gives its tools (`toolEnvironment` over its own,
 * which the planner's probes get too) with Mesa's shader cache under the build's data folder.
 */
const runEnvironment = (dataDir) => ({
  ...service.tools.toolEnvironment(process.env),
  MESA_SHADER_CACHE_DIR: join(dataDir, "mesa-shader-cache"),
  // As MediaTools bounds it.
  MESA_SHADER_CACHE_MAX_SIZE: "64M",
});

/** The files Mesa's shader cache holds for a build: a warm cache skips the driver's compile. */
const shaderCacheFiles = (dataDir) => {
  const count = (folder) =>
    existsSync(folder)
      ? readdirSync(folder, { withFileTypes: true }).reduce((sum, entry) => sum + (entry.isDirectory() ? count(join(folder, entry.name)) : 1), 0)
      : 0;
  return count(join(dataDir, "mesa-shader-cache"));
};

const planAll = async (clips) => {
  const plans = new Map();
  const inventories = {};
  for (const build of settings.builds) {
    const dataDir = join(work, `data-${build}`);
    mkdirSync(dataDir, { recursive: true });
    for (const path of settings.paths) {
      say(`planning ${build} ${path}`);
      const cases = Bench.casesOf({ ...settings, builds: [build], paths: [path] }, scenes);
      let planner;
      try {
        planner = await plannerFor(service, {
          ffmpeg: join(tools[build].dir, "ffmpeg"),
          ffprobe: join(tools[build].dir, "ffprobe"),
          hardware: Bench.PATHS[path],
          dataDir,
          device: flags.device,
        });
      } catch (error) {
        for (const testCase of cases) plans.set(Bench.caseId(testCase), { failed: `planning: ${error.message}` });
        continue;
      }
      try {
        for (const testCase of cases) {
          const clip = clips[testCase.scene];
          if (clip.failed !== undefined) {
            plans.set(Bench.caseId(testCase), { failed: `clip: ${clip.failed}` });
            continue;
          }
          try {
            const stat = statSync(clip.path);
            plans.set(
              Bench.caseId(testCase),
              await planner.plan({
                clip: clip.path,
                codec: testCase.codec,
                maxHeight: testCase.size,
                sizeBytes: stat.size,
                modifiedAtMs: Math.round(stat.mtimeMs),
                outputDirectory: join(work, "runs", Bench.caseId(testCase)),
              }),
            );
          } catch (error) {
            plans.set(Bench.caseId(testCase), { failed: `planning: ${error.message}` });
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
 * The service's arguments with ffmpeg's `-benchmark` line let through: `-benchmark` first and the
 * log level raised to `info`, where ffmpeg prints it. Nothing else in the command changes.
 */
const benchmarked = (args) => {
  const level = args.indexOf("-v");
  return ["-benchmark", ...(level < 0 ? ["-v", "info", ...args] : args.with(level + 1, "info"))];
};

/**
 * One run of `args` with `build`'s ffmpeg: the encode's own time and CPU (`-benchmark`), when its
 * first fragment landed in `outputDirectory` (watched, from the start of the program), when it
 * ended, and its GPU engine time, read from its DRM descriptors every 5 ms while it runs (the last
 * 5 ms before it exits are not read). A run with no fragment by `FIRST_FRAGMENT_WAIT_SECONDS`, or
 * still going at `RUN_WAIT_SECONDS`, is killed and fails.
 */
const runOnce = async (build, args, outputDirectory, env) => {
  rmSync(outputDirectory, { recursive: true, force: true });
  mkdirSync(outputDirectory, { recursive: true });
  let firstFragment;
  const begin = performance.now();
  const watcher = watch(outputDirectory, (_, name) => {
    if (firstFragment === undefined && name !== null && FRAGMENT.test(String(name))) firstFragment = (performance.now() - begin) / 1000;
  });
  const child = spawn(ffmpegOf(build), benchmarked(args), { env, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(-65_536)));
  let finished;
  child.on("close", (code, signal) => (finished = { code, signal, at: (performance.now() - begin) / 1000 }));
  const readings = [];
  let stopped;
  try {
    while (finished === undefined) {
      const elapsed = (performance.now() - begin) / 1000;
      if (stopped === undefined && firstFragment === undefined && elapsed > FIRST_FRAGMENT_WAIT_SECONDS) {
        stopped = `no fragment in ${FIRST_FRAGMENT_WAIT_SECONDS} s`;
      } else if (stopped === undefined && elapsed > RUN_WAIT_SECONDS) {
        stopped = `still running at ${RUN_WAIT_SECONDS} s`;
      }
      if (firstFragment === undefined && readdirSync(outputDirectory).some((name) => FRAGMENT.test(name))) firstFragment = elapsed;
      const pid = ffmpegUnder(child.pid);
      if (stopped !== undefined) {
        // ffmpeg ignores the signal it is sent while an encoder holds its threads.
        try {
          if (pid !== undefined) process.kill(pid, "SIGKILL");
        } catch {
          // It exited meanwhile.
        }
        child.kill("SIGKILL");
      } else if (pid !== undefined) {
        readings.push(Bench.readFdinfo(fdinfoOf(pid)));
      }
      await sleep(5);
    }
  } finally {
    watcher.close();
  }
  const failed =
    stopped !== undefined
      ? `failed: ${stopped}`
      : finished.code === 0
        ? undefined
        : `failed: ${finished.code ?? finished.signal}: ${stderr.trim().split("\n").filter((line) => !line.startsWith("bench:")).at(-1) ?? ""}`;
  return { endSeconds: finished.at, firstFragmentSeconds: firstFragment, bench: Bench.parseBenchmark(stderr), engines: Bench.engineTotals(readings), failed };
};

/** The output as one MP4: the init segment and every fragment in order. */
const joinFragments = (outputDirectory) => {
  const fragments = readdirSync(outputDirectory)
    .filter((name) => FRAGMENT.test(name))
    .toSorted((left, right) => Number(FRAGMENT.exec(left)[1]) - Number(FRAGMENT.exec(right)[1]));
  if (!existsSync(join(outputDirectory, "init.mp4")) || fragments.length === 0) throw new Error("the run wrote no init segment or no fragment");
  const joined = join(outputDirectory, "out.mp4");
  writeFileSync(joined, Buffer.concat(["init.mp4", ...fragments].map((name) => readFileSync(join(outputDirectory, name)))));
  return joined;
};

/** The runs' engine time: each engine's median, or what `engineTotals` gave when a run read none. */
const enginesOf = (runs) => {
  if (runs.some((each) => each.engines === undefined)) return undefined;
  if (runs.some((each) => each.engines.cycles)) return { cycles: true };
  const names = new Set(runs.flatMap((each) => Object.keys(each.engines.nanoseconds)));
  return { nanoseconds: Object.fromEntries([...names].map((name) => [name, Bench.median(runs.map((each) => each.engines.nanoseconds[name] ?? 0))])) };
};

const measure = async (testCase, plan, clip) => {
  const outputDirectory = join(work, "runs", Bench.caseId(testCase));
  const env = runEnvironment(join(work, `data-${testCase.build}`));
  const runs = [];
  const digests = [];
  for (let index = 0; index < repeat; index += 1) {
    const result = await runOnce(testCase.build, plan.args, outputDirectory, env);
    if (result.failed !== undefined) return { status: result.failed };
    const joined = joinFragments(outputDirectory);
    digests.push(await fileSha(joined));
    if (index === 0) renameSync(joined, `${outputDirectory}.mp4`);
    runs.push(result);
  }
  const packets = Bench.parsePackets(
    run(ffprobe9, ["-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time,size,flags", "-of", "csv=p=0", `${outputDirectory}.mp4`]),
  );
  if (!flags.keep) rmSync(outputDirectory, { recursive: true, force: true });
  const opening = plan.starts.length > 1 ? packets.filter((packet) => packet.time < plan.starts[1] - 0.001).length : 0;
  return {
    // Scoring makes it `ok` or a failure (`scoredStatus`).
    status: "not scored yet",
    duration: clip.seconds,
    encodeSeconds: Bench.median(runs.map((each) => each.bench?.real)),
    cpu: { user: Bench.median(runs.map((each) => each.bench?.user)), system: Bench.median(runs.map((each) => each.bench?.system)) },
    firstFragmentSeconds: Bench.median(runs.map((each) => each.firstFragmentSeconds)),
    steadyFps: Bench.median(runs.map((each) => (packets.length - opening) / (each.endSeconds - each.firstFragmentSeconds))),
    engines: enginesOf(runs),
    frames: packets.length,
    segments: Bench.segmentBytes(packets, plan.starts, plan.end),
    keys: Bench.keyframesAt(packets, plan.starts, 1 / (plan.frameRate ?? 24)),
    sha: digests[0],
    sameBytes: repeat === 1 ? undefined : digests.every((digest) => digest === digests[0]),
  };
};

// ------------------------------------------------------------------------------------------ score

const VMAF_MODEL = "vmaf_v0.6.1";

/** ffmpeg 9 with `args`, killed if it runs longer than `seconds`. */
const scorer = (args, seconds) =>
  new Promise((done, failed) => {
    const child = spawn(ffmpeg9Tool, ["-nostdin", "-v", "error", ...args], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      stderr = `stopped after ${seconds} s`;
    }, seconds * 1000);
    child.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(-8192)));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) done();
      else failed(new Error(`scoring failed: ${stderr.trim().split("\n").at(-1)}`));
    });
  });

/**
 * VMAF and SSIM of an output against its scene through the scorer's graph (`scoreGraph`: both
 * restamped by place on one time base), then each picture's SSIM against the scene picture either
 * side: how many pictures one of those beats (`displacedPictures`), and the most in a row. Each pass may take 60 s and
 * ten times the clip.
 */
const score = async (testCase, plan, clip) => {
  const output = join(work, "runs", `${Bench.caseId(testCase)}.mp4`);
  const vmafLog = `${output}.vmaf.json`;
  const ssimLog = (shift) => `${output}.ssim${shift}.txt`;
  const limit = 60 + 10 * clip.seconds;
  const graph = (shift) =>
    Clips.scoreGraph({
      width: plan.width,
      height: plan.height,
      hdr: clip.hdr,
      // Any one rate pairs by place; the clip's own keeps the stamps near its times.
      rate: plan.frameRate ?? 24,
      vmafLog: shift === 0 ? vmafLog : undefined,
      ssimLog: ssimLog(shift),
      shift,
      frames: shift === 0 ? undefined : clip.pictures - 1,
    });
  await scorer(["-i", output, "-i", clip.path, "-filter_complex", graph(0), "-map", "[v]", "-map", "[s]", "-f", "null", "-"], limit);
  for (const shift of [-1, 1]) await scorer(["-i", output, "-i", clip.path, "-filter_complex", graph(shift), "-map", "[s]", "-f", "null", "-"], limit);
  // VMAF at the scene's own size, the output scaled up to it, which moves where VMAF at the output's
  // size reaches the model's ceiling (the fast scene's motion).
  const sceneLog = `${output}.vmaf-scene.json`;
  const atScene = Clips.scoreGraph({
    width: plan.width,
    height: plan.height,
    hdr: clip.hdr,
    rate: plan.frameRate ?? 24,
    vmafLog: sceneLog,
    sceneSize: { width: clip.width, height: clip.height },
  });
  await scorer(["-i", output, "-i", clip.path, "-filter_complex", atScene, "-map", "[v]", "-map", "[s]", "-f", "null", "-"], limit);
  const ssimOf = (shift) => Bench.parseSsim(readFileSync(ssimLog(shift), "utf8"));
  const [at, sceneBefore, sceneAfter] = [ssimOf(0), ssimOf(1), ssimOf(-1)];
  const displaced =
    at === undefined || sceneBefore === undefined || sceneAfter === undefined
      ? undefined
      : Clips.displacedPictures({ at: at.values, sceneBefore: sceneBefore.values, sceneAfter: sceneAfter.values });
  const result = {
    vmaf: Bench.parseVmaf(readFileSync(vmafLog, "utf8")),
    vmafScene: Bench.parseVmaf(readFileSync(sceneLog, "utf8")),
    ssim: at === undefined ? undefined : { mean: at.mean, frames: at.frames },
    displaced: displaced?.length,
    displacedRun: displaced === undefined ? undefined : Clips.longestRun(displaced),
  };
  if (!flags.keep) for (const file of [output, vmafLog, sceneLog, ssimLog(-1), ssimLog(0), ssimLog(1)]) rmSync(file, { force: true });
  return result;
};

/** The status a scored row takes: `ok`, unless a count or the pairing says otherwise. */
const scoredStatus = (entry, scores, clip) => {
  const { vmaf, ssim, displaced, displacedRun } = scores;
  if (vmaf === undefined) return "failed: VMAF measured no frames";
  if (ssim === undefined || displaced === undefined || displacedRun === undefined) return "failed: SSIM measured no frames";
  if (entry.frames !== clip.pictures) return `failed: the output holds ${entry.frames} pictures of the scene's ${clip.pictures}`;
  if (vmaf.frames !== entry.frames) return `failed: VMAF compared ${vmaf.frames} pictures of ${entry.frames}`;
  if (ssim.frames !== entry.frames) return `failed: SSIM compared ${ssim.frames} pictures of ${entry.frames}`;
  if (!Clips.pairedInPlace(displacedRun, entry.frames)) {
    return `failed: pictures met a neighbour: ${displacedRun} in a row (${displaced} of ${entry.frames} in all) score higher against the scene picture before or after their own`;
  }
  return "ok";
};

const pool = async (items, jobs, work) => {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(jobs, items.length) }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        await work(items[index]);
      }
    }),
  );
};

// ----------------------------------------------------------------------------------------- results

const measured = new Map();
let plans = new Map();
let environment = {};

/** The table as it stands: every case, measured or not yet, into results.tsv, .json, and .md. */
const writeResults = (cases) => {
  const rows = cases.map((testCase) => {
    const id = Bench.caseId(testCase);
    const plan = plans.get(id);
    const clip = environment.scenes?.find((scene) => scene.id === testCase.scene);
    return Bench.resultRow(testCase, plan?.args === undefined ? undefined : plan, {
      duration: clip?.seconds,
      ...(measured.get(id) ?? { status: "not run yet" }),
    });
  });
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "results.tsv"), Bench.toTsv(rows));
  writeFileSync(
    join(out, "results.json"),
    `${JSON.stringify({ environment, rows, plans: Object.fromEntries([...plans].map(([id, plan]) => [id, { ...plan, args: plan.args?.join(" ") }])) }, null, 2)}\n`,
  );
  // In the table's order: an object lists a key such as "9" before "7.1".
  const builds = settings.builds.flatMap((build) => (environment.builds?.[build] === undefined ? [] : [[build, environment.builds[build]]]));
  writeFileSync(
    join(out, "results.md"),
    [
      `# Transcode benchmark: ${label}`,
      "",
      `Source ${revision.slice(0, 12)}${dirty ? " (uncommitted changes)" : ""}, tool ${tool.revision.slice(0, 12)}${tool.dirty ? " (uncommitted changes)" : ""}, ${environment.date}, ${environment.elapsedSeconds ?? "—"} s.`,
      `Library ${environment.library}. Load average at start ${loadStart}${environment.load?.afterRuns === undefined ? "" : `, after the encodes ${environment.load.afterRuns}`}${environment.load?.end === undefined ? "" : `, at the end ${environment.load.end}`}.`,
      ...builds.map(
        ([build, info]) =>
          `- ${build}: ${info.version}${info.image === undefined ? ` (${info.store})` : ` (${info.image}, ${info.revision.slice(0, 12)})`}; start-up ${info.startSeconds.toFixed(3)} s; Mesa shader cache ${info.shaderCacheFiles === 0 ? "cold" : `warm, ${info.shaderCacheFiles} files`}`,
      ),
      `- scorer: ${environment.scorer?.version}, ${VMAF_MODEL}`,
      ...(environment.scenes ?? []).filter((scene) => scene.failed !== undefined).map((scene) => `- scene ${scene.id} not cut: ${scene.failed}`),
      "",
      ...Bench.SUMMARY_NOTES.flatMap((note) => [note, ""]),
      Bench.summaryMarkdown(rows),
      "",
      Bench.rowsMarkdown(rows),
      "",
    ].join("\n"),
  );
  return rows;
};

// ------------------------------------------------------------------------------------------- main

const cases = Bench.casesOf(settings, scenes);
environment = {
  label,
  date: new Date(started).toISOString(),
  tool,
  source: { path: source, revision, dirty },
  host: {
    cpu: cpus()[0]?.model,
    threads: cpus().length,
    // The CPUs this process may run on (its affinity) and the cgroup's quota: CPU rows' bytes and
    // speed move with them.
    usableCpus: availableParallelism(),
    cpuQuota: Bench.cpuQuotaOf(existsSync("/sys/fs/cgroup/cpu.max") ? readFileSync("/sys/fs/cgroup/cpu.max", "utf8") : ""),
    kernel: release(),
  },
  load: { start: loadStart },
  repeat,
  builds: Object.fromEntries(
    settings.builds.map((build) => [
      build,
      { ...tools[build], version: versionOf(build), startSeconds: startupOf(build), shaderCacheFiles: shaderCacheFiles(join(work, `data-${build}`)) },
    ]),
  ),
  scorer: { ffmpeg: join(ffmpeg9, "ffmpeg"), version: versionOf(9), vmafModel: VMAF_MODEL },
};

const clips = clipsOf();
environment.library = libraryId;
environment.scenes = Object.values(clips).map(({ path, ...scene }) => scene);
writeResults(cases);

({ plans, inventories: environment.devices } = await planAll(clips));
writeResults(cases);

say(`running ${cases.length} encodes, ${repeat} time${repeat === 1 ? "" : "s"} each`);
for (const [index, testCase] of cases.entries()) {
  const id = Bench.caseId(testCase);
  const plan = plans.get(id);
  if (plan?.failed !== undefined) {
    measured.set(id, { status: `failed: ${plan.failed}` });
  } else if (plan?.args === undefined) {
    measured.set(id, { status: `refused: ${plan?.refused ?? "no plan"}` });
  } else if (!Bench.encodesOnPath(plan.chain, testCase.path)) {
    measured.set(id, { status: `not-on-path: ${plan.chain}` });
  } else {
    try {
      measured.set(id, await measure(testCase, plan, clips[testCase.scene]));
    } catch (error) {
      measured.set(id, { status: `failed: ${error.message}` });
    }
  }
  writeResults(cases);
  if ((index + 1) % 10 === 0) say(`ran ${index + 1} of ${cases.length}`);
}
environment.load.afterRuns = loadavg();

say(`scoring with ${settings.jobs} at a time`);
await pool(
  cases.filter((testCase) => measured.get(Bench.caseId(testCase))?.sha !== undefined),
  settings.jobs,
  async (testCase) => {
    const id = Bench.caseId(testCase);
    const entry = measured.get(id);
    const clip = clips[testCase.scene];
    try {
      const scores = await score(testCase, plans.get(id), clip);
      measured.set(id, { ...entry, ...scores, status: scoredStatus(entry, scores, clip) });
    } catch (error) {
      measured.set(id, { ...entry, status: `failed: ${error.message}` });
    }
    writeResults(cases);
  },
);

environment.load.end = loadavg();
environment.elapsedSeconds = Math.round((Date.now() - started) / 1000);
const rows = writeResults(cases);
writeFileSync(join(out, "done"), `${new Date().toISOString()}\n`);
say(`wrote ${join(out, "results.md")}`);
process.stdout.write(`${Bench.summaryMarkdown(rows)}\n`);
