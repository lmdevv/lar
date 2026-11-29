#!/usr/bin/env node
// How the transcode benchmark's scenes are chosen, to run again: per-frame spatial and temporal
// information (ITU-T P.910 SI and TI, ffmpeg's `siti`) of the demo library's titles at half size,
// read in the published image with the library mounted, then every 12 s window (one every 2 s) of
// each title's pictured running time ranked by mean SI, mean TI without its cut frames, and its
// frames at a scene cut. `stats` gives the same figures for each of `SCENES` over its own span
// (the HDR scene's from its SDR edition), which its `why` quotes.
//
//   transcode-bench-scenes.mjs scan --out DIR [--image IMG]    one DIR/<title>.siti per title
//   transcode-bench-scenes.mjs rank --out DIR                  the best windows for each corner
//   transcode-bench-scenes.mjs stats [--image IMG]             SCENES' figures over their spans
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { SCENES } from "./transcode-bench.mjs";

/**
 * The titles scanned: each one's file, whether it is a 1080-class SDR film (the static, detailed,
 * and fast corners come from those), and the running time that shows pictures, without its titles
 * and credits.
 */
export const TITLES = {
  sintel: { file: "Movies/Sintel (2010)/Sintel (2010).mkv", film: true, pictured: [30, 720] },
  tears: { file: "Movies/Tears of Steel (2012)/Tears of Steel (2012).mov", film: true, pictured: [30, 600] },
  cosmos: { file: "Movies/Cosmos Laundromat - First Cycle (2015)/Cosmos Laundromat - First Cycle (2015).mp4", film: true, pictured: [30, 640] },
  feature: { file: "Movies/[movies] Feature Test (2010)/[movies] Feature Test (2010) {edition-Direct Play}.mp4", film: true, pictured: [36, 290] },
  elephants: { file: "Movies/Elephants Dream (2006)/Elephants Dream (2006).mov", film: false, pictured: [30, 600] },
  pioneer1: { file: "Shows/Pioneer One (2010)/Season 01/Pioneer One (2010) - S01E01 - Earthfall.mp4", film: false, pictured: [60, 1800] },
  caminandes2: { file: "Shows/Caminandes (2013)/Season 01/Caminandes (2013) - S01E02 - Gran Dillama.ogv", film: false, pictured: [10, 130] },
};

/** ffmpeg's `siti` per frame as `time si ti` lines, from its metadata printed to standard out. */
const SITI_GRAPH = "scale=iw/2:-2,siti,metadata=print:file='pipe\\:1'";

/** `{ time, si, ti }` per frame from ffmpeg's printed metadata (`frame:… pts_time:…`, `lavfi.siti.*=…`). */
export const parseSiti = (text) => {
  const frames = [];
  let time;
  let si;
  for (const line of String(text).split("\n")) {
    const at = /pts_time:([\d.]+)/.exec(line);
    if (at !== null) time = Number(at[1]);
    const value = /^lavfi\.siti\.(si|ti)=([\d.]+)/.exec(line.trim());
    if (value?.[1] === "si") si = Number(value[2]);
    if (value?.[1] === "ti" && time !== undefined && si !== undefined) frames.push({ time, si, ti: Number(value[2]) });
  }
  return frames;
};

/**
 * One stretch's figures from its frames: mean SI; the frames at a scene cut, whose TI is over three
 * times the stretch's median and over 20; mean TI without them; and the lowest SI (a black frame
 * reads near 0). The first frame has no TI of its own (nothing before it) and is left out of both.
 */
export const stretchOf = (frames) => {
  const moving = frames.slice(1);
  const middle = moving.map((frame) => frame.ti).toSorted((left, right) => left - right)[Math.floor(moving.length / 2)];
  const cut = (frame) => frame.ti > 3 * middle && frame.ti > 20;
  const still = moving.filter((frame) => !cut(frame));
  return {
    si: frames.reduce((sum, frame) => sum + frame.si, 0) / frames.length,
    ti: still.reduce((sum, frame) => sum + frame.ti, 0) / still.length,
    cuts: moving.filter(cut).length,
    minSi: Math.min(...frames.map((frame) => frame.si)),
  };
};

/** Every `length` s window of a title's frames, one every `step` s, inside its pictured time. */
export const windowsOf = (title, frames, { length = 12, step = 2 } = {}) => {
  const [from, to] = TITLES[title].pictured;
  const end = Math.min(to, frames.at(-1)?.time ?? 0);
  const windows = [];
  for (let start = from; start + length <= end; start += step) {
    const inside = frames.filter((frame) => frame.time >= start && frame.time < start + length);
    if (inside.length >= 100) windows.push({ title, start, ...stretchOf(inside) });
  }
  return windows;
};

/**
 * The best windows for each corner: static (lowest TI, no cut) and detailed (highest SI, no cut)
 * among the films, fast (highest TI, at most one cut frame) among the films, and grain (the show
 * shot on video, no cut, the most detail at a middling TI after its opening). A window whose
 * lowest SI is near black is left out.
 */
export const rank = (windows) => {
  const pictured = windows.filter((window) => window.minSi > 8);
  const films = pictured.filter((window) => TITLES[window.title].film);
  return {
    static: films.filter((window) => window.cuts === 0).toSorted((a, b) => a.ti - b.ti),
    detailed: films.filter((window) => window.cuts === 0).toSorted((a, b) => b.si - a.si),
    fast: films.filter((window) => window.cuts <= 1).toSorted((a, b) => b.ti - a.ti),
    grain: pictured
      .filter((window) => window.title === "pioneer1" && window.cuts === 0 && window.start >= 300 && window.ti >= 6 && window.ti <= 16)
      .toSorted((a, b) => b.si - a.si),
  };
};

// ------------------------------------------------------------------------------------------ main

const main = () => {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { out: { type: "string" }, image: { type: "string", default: "ghcr.io/lmdevv/media:main" } },
  });
  const root = resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
  const library = readFileSync(join(root, "deploy", "demo-library", "image"), "utf8").trim();
  const siti = (file, span = []) => {
    const result = spawnSync(
      "docker",
      [
        "run", "--rm", "--network", "none", "--user", `${process.getuid()}:${process.getgid()}`,
        "--mount", `type=image,source=${library},target=/library,readonly`, "--entrypoint", "/usr/bin/ffmpeg", values.image,
        "-nostdin", "-v", "error", ...span, "-i", `/library/${file}`, "-map", "0:v:0", "-vf", SITI_GRAPH, "-f", "null", "-",
      ],
      { encoding: "utf8", maxBuffer: 1 << 30 },
    );
    if (result.status !== 0) throw new Error(`${file}: ${result.stderr.trim().split("\n").at(-1)}`);
    return parseSiti(result.stdout);
  };
  const [command] = positionals;
  if (command === "scan") {
    if (values.out === undefined) throw new Error("scan needs --out DIR");
    mkdirSync(values.out, { recursive: true });
    for (const [title, { file }] of Object.entries(TITLES)) {
      process.stderr.write(`scanning ${title}\n`);
      writeFileSync(join(values.out, `${title}.siti`), `${JSON.stringify(siti(file))}\n`);
    }
  } else if (command === "rank") {
    if (values.out === undefined) throw new Error("rank needs --out DIR");
    const windows = Object.keys(TITLES).flatMap((title) => windowsOf(title, JSON.parse(readFileSync(join(values.out, `${title}.siti`), "utf8"))));
    for (const [corner, list] of Object.entries(rank(windows))) {
      process.stdout.write(`== ${corner}\n`);
      for (const window of list.slice(0, 8)) {
        process.stdout.write(`${window.title.padEnd(12)} ${String(window.start).padStart(5)} s  SI ${window.si.toFixed(1)}  TI ${window.ti.toFixed(1)}  cut frames ${window.cuts}\n`);
      }
    }
  } else if (command === "stats") {
    for (const scene of SCENES) {
      // The HDR scene's figures are its SDR edition's, the same pictures at the same times.
      const file = scene.hdr ? TITLES.feature.file : scene.file;
      const figures = stretchOf(siti(file, ["-ss", scene.start.toFixed(6), "-t", scene.duration.toFixed(6)]));
      process.stdout.write(`${scene.id.padEnd(9)} SI ${figures.si.toFixed(1)}  TI ${figures.ti.toFixed(1)}  cut frames ${figures.cuts}\n`);
    }
  } else {
    throw new Error("usage: transcode-bench-scenes.mjs scan|rank|stats");
  }
};

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
