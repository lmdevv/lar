import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);

const ffmpegPath = process.env["FFMPEG_PATH"] ?? "ffmpeg";

/** Paths of the generated files, relative to the library roots. */
export interface FixtureLibrary {
  readonly moviesRoot: string;
  readonly showsRoot: string;
  /**
   * H.264/AAC in MP4: direct play everywhere. 12 seconds, a keyframe every 2 seconds, and two
   * chapters ("Opening" to 0:05, then "Credits").
   */
  readonly directMovie: string;
  /**
   * H.264 with B-frames, AC-3 and E-AC-3 tracks in MKV, an embedded SRT, and sidecar SRT and ASS
   * subtitles. 12 seconds, a keyframe every 2 seconds. The B-frames make ffmpeg's stream-copy seek
   * start one keyframe early.
   */
  readonly remuxMovie: string;
  /** HEVC Main 10 tagged as HDR10 (BT.2020, PQ) in MKV. */
  readonly hdrMovie: string;
  /** A loose file with a scene-release name in the movies root. */
  readonly messyMovie: string;
  readonly episodes: ReadonlyArray<string>;
}

const encode = async (args: ReadonlyArray<string>, output: string): Promise<void> => {
  await mkdir(dirname(output), { recursive: true });
  await run(ffmpegPath, [
    "-hide_banner",
    "-nostdin",
    "-v",
    "error",
    "-y",
    ...args,
    "-threads",
    "2",
    output,
  ]);
};

const testVideo = (seconds: number, size: string): ReadonlyArray<string> => [
  "-f",
  "lavfi",
  "-i",
  `testsrc2=size=${size}:rate=24:duration=${seconds}`,
];

const testAudio = (seconds: number, frequency: number): ReadonlyArray<string> => [
  "-f",
  "lavfi",
  "-i",
  `sine=frequency=${frequency}:sample_rate=48000:duration=${seconds}`,
];

const h264 = ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "48"];

const image = (color: string, size: string, output: string): Promise<void> =>
  encode(["-f", "lavfi", "-i", `color=c=${color}:s=${size}`, "-frames:v", "1"], output);

const SRT = `1
00:00:01,000 --> 00:00:03,000
Hello from the fixture.

2
00:00:04,000 --> 00:00:06,500
<i>Second</i> line & more.
`;

const ASS = `[Script Info]
ScriptType: v4.00+

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,20,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,1,0,2,10,10,10,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:02.50,Default,,0,0,0,,{\\b1}Bonjour{\\b0} le monde
`;

const CHAPTERS = `;FFMETADATA1
[CHAPTER]
TIMEBASE=1/1000
START=0
END=5000
title=Opening
[CHAPTER]
TIMEBASE=1/1000
START=5000
END=12000
title=Credits
`;

const MOVIE_NFO = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<movie>
  <title>Big Buck Fixture</title>
  <originaltitle>Big Buck Fixture</originaltitle>
  <year>2008</year>
  <plot>A rabbit &amp; a test pattern.</plot>
  <mpaa>PG</mpaa>
  <ratings>
    <rating name="imdb" max="10" default="true"><value>7.5</value><votes>100</votes></rating>
  </ratings>
  <genre>Animation</genre>
  <genre>Comedy</genre>
  <uniqueid type="tmdb" default="true">10378</uniqueid>
  <uniqueid type="imdb">tt1254207</uniqueid>
</movie>
`;

const SHOW_NFO = `<?xml version="1.0" encoding="UTF-8"?>
<tvshow>
  <title>Fixture Show</title>
  <year>2021</year>
  <plot><![CDATA[A show made of <colour bars>.]]></plot>
  <genre>Drama</genre>
  <uniqueid type="tvdb">123456</uniqueid>
  <uniqueid type="tmdb" default="true">99999</uniqueid>
</tvshow>
`;

const EPISODE_NFO = `<?xml version="1.0" encoding="UTF-8"?>
<episodedetails>
  <title>Pilot (Local)</title>
  <season>1</season>
  <episode>1</episode>
  <aired>2021-01-01</aired>
  <plot>The first one.</plot>
</episodedetails>
`;

const DIRECT_MOVIE = "Big Buck Fixture (2008)/Big Buck Fixture (2008).mp4";

const REMUX_MOVIE = "Remux Fixture (2015)/Remux Fixture (2015).mkv";

const HDR_MOVIE = "HDR Fixture (2020)/HDR Fixture (2020).mkv";

const MESSY_MOVIE = "Messy.Release.Name.2012.1080p.BluRay.x264-GROUP.mkv";

const SHOW = "Fixture Show (2021)";

const EPISODES: ReadonlyArray<string> = [
  `${SHOW}/Season 01/Fixture Show - S01E01 - Pilot.mkv`,
  `${SHOW}/Season 01/Fixture Show - S01E02 - Second.mkv`,
  `${SHOW}/Season 01/Fixture Show - S01E03E04 - Double.mkv`,
  `${SHOW}/Season 02/Fixture.Show.S02E01.Return.720p.WEB-DL.mp4`,
  `${SHOW}/Season 02/Fixture Show - 2x02 - Again.mp4`,
  `${SHOW}/Specials/Fixture Show - S00E01 - Special.mkv`,
];

const READY_SENTINEL = ".ready";

const fixtureLayout = (root: string): FixtureLibrary => ({
  moviesRoot: join(root, "movies"),
  showsRoot: join(root, "shows"),
  directMovie: DIRECT_MOVIE,
  remuxMovie: REMUX_MOVIE,
  hdrMovie: HDR_MOVIE,
  messyMovie: MESSY_MOVIE,
  episodes: EPISODES,
});

interface CachedFixtures {
  readonly dir: string;
  readonly manifest: ReadonlyArray<ManifestEntry>;
}

/** Copies a cached fixture tree by writing bytes so libuv never invokes `fchown` under seccomp. */
const copyCachedBytes = async (cached: CachedFixtures, to: string): Promise<void> => {
  const dirs = new Set(cached.manifest.map(([relPath]) => dirname(join(to, relPath))));

  await Promise.all([...dirs].map((dir) => mkdir(dir, { recursive: true })));

  await Promise.all(
    cached.manifest.map(async ([relPath, expectedSize]) => {
      const bytes = await readFile(join(cached.dir, relPath));

      if (bytes.length !== expectedSize) {
        throw new Error(`cached fixture ${relPath} size mismatch`);
      }

      await writeFile(join(to, relPath), bytes);
    }),
  );
};

type ManifestEntry = readonly [path: string, size: number];

const listFiles = async (root: string, current = root): Promise<ReadonlyArray<ManifestEntry>> => {
  const entries = await readdir(current, { withFileTypes: true });

  const nested = await Promise.all(
    entries.map(async (entry): Promise<ReadonlyArray<ManifestEntry>> => {
      if (entry.name === READY_SENTINEL) return [];

      const fullPath = join(current, entry.name);

      if (entry.isDirectory()) return listFiles(root, fullPath);

      if (entry.isFile()) {
        const info = await stat(fullPath);

        return [[relative(root, fullPath), info.size]];
      }

      return [];
    }),
  );

  return nested.flat().toSorted(([a], [b]) => a.localeCompare(b));
};

const formatManifest = (entries: ReadonlyArray<ManifestEntry>): string =>
  `${entries.map(([relPath, size]) => `${String(size)}\t${relPath}`).join("\n")}\n`;

const parseManifest = (raw: string): ReadonlyArray<ManifestEntry> | undefined => {
  const lines = raw.split("\n").filter((line) => line !== "");

  if (lines.length === 0) return undefined;

  const entries: Array<ManifestEntry> = [];

  for (const line of lines) {
    const tab = line.indexOf("\t");

    if (tab <= 0) return undefined;

    const size = Number(line.slice(0, tab));
    const relPath = line.slice(tab + 1);

    if (!Number.isInteger(size) || size < 0 || relPath === "") return undefined;

    entries.push([relPath, size]);
  }

  return entries;
};

const loadValidCacheEntry = async (dir: string): Promise<CachedFixtures | undefined> => {
  try {
    const manifest = parseManifest(await readFile(join(dir, READY_SENTINEL), "utf8"));

    if (manifest === undefined) return undefined;

    const checks = await Promise.all(
      manifest.map(async ([relPath, expectedSize]) => {
        const info = await stat(join(dir, relPath));

        return info.isFile() && info.size === expectedSize;
      }),
    );

    return checks.every(Boolean) ? { dir, manifest } : undefined;
  } catch {
    return undefined;
  }
};

const resolveExecutable = async (command: string): Promise<string> => {
  if (command.includes("/") || command.includes("\\")) {
    try {
      return await realpath(command);
    } catch {
      return command;
    }
  }

  const dirs = (process.env["PATH"] ?? "").split(delimiter).filter((dir) => dir !== "");

  const resolved = await Promise.all(
    dirs.map(async (dir) => {
      const candidate = join(dir, command);

      try {
        await access(candidate, constants.X_OK);

        return await realpath(candidate);
      } catch {
        return undefined;
      }
    }),
  );

  return resolved.find((match) => match !== undefined) ?? command;
};

const ensurePrivateCacheBase = async (): Promise<string | undefined> => {
  const uid = process.getuid?.();
  const suffix = uid === undefined ? "" : `-${String(uid)}`;
  const cacheBase = join(tmpdir(), `lar-fixture-cache${suffix}`);

  try {
    await mkdir(cacheBase, { recursive: true, mode: 0o700 });
    const info = await lstat(cacheBase);

    if (!info.isDirectory()) return undefined;

    if (uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0)) return undefined;

    return cacheBase;
  } catch {
    return undefined;
  }
};

const quarantineDir = async (cacheBase: string, target: string): Promise<void> => {
  const stale = join(cacheBase, `.stale-${String(process.pid)}-${randomUUID()}`);

  try {
    await rename(target, stale);
    await rm(stale, { recursive: true, force: true });
  } catch {
    await rm(target, { recursive: true, force: true }).catch(() => undefined);
  }
};

const buildFixtureLibrary = async (root: string): Promise<FixtureLibrary> => {
  const layout = fixtureLayout(root);
  const { moviesRoot, showsRoot, directMovie, remuxMovie, hdrMovie, messyMovie, episodes } = layout;

  const remuxDir = join(moviesRoot, dirname(remuxMovie));
  const srtPath = join(remuxDir, "Remux Fixture (2015).en.srt");
  const chaptersPath = join(root, "chapters.txt");
  await mkdir(remuxDir, { recursive: true });
  await writeFile(chaptersPath, CHAPTERS);
  await writeFile(srtPath, SRT);
  await writeFile(join(remuxDir, "Remux Fixture (2015).fr.forced.ass"), ASS);

  await Promise.all([
    encode(
      [
        ...testVideo(12, "320x180"),
        ...testAudio(12, 440),
        "-i",
        chaptersPath,
        "-map",
        "0:v",
        "-map",
        "1:a",
        "-map_chapters",
        "2",
        ...h264,
        "-c:a",
        "aac",
        "-movflags",
        "+faststart",
      ],
      join(moviesRoot, directMovie),
    ),
    encode(
      [
        ...testVideo(12, "320x180"),
        ...testAudio(12, 440),
        ...testAudio(12, 660),
        "-i",
        srtPath,
        "-map",
        "0:v",
        "-map",
        "1:a",
        "-map",
        "2:a",
        "-map",
        "3:s",
        ...h264,
        "-bf",
        "2",
        "-c:a:0",
        "ac3",
        "-c:a:1",
        "eac3",
        "-ac:a:1",
        "6",
        "-c:s",
        "srt",
        "-metadata:s:a:0",
        "language=eng",
        "-metadata:s:a:1",
        "language=fre",
        "-metadata:s:s:0",
        "language=eng",
        "-disposition:a:0",
        "default",
        "-disposition:s:0",
        "0",
      ],
      join(moviesRoot, remuxMovie),
    ),
    encode(
      [
        ...testVideo(6, "320x180"),
        ...testAudio(6, 440),
        "-vf",
        "setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc",
        "-c:v",
        "libx265",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p10le",
        "-x265-params",
        "log-level=error:pools=2:frame-threads=2:keyint=48:hdr10=1:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1):max-cll=1000,400",
        "-c:a",
        "aac",
      ],
      join(moviesRoot, hdrMovie),
    ),
    encode(
      [...testVideo(2, "160x90"), ...testAudio(2, 330), ...h264, "-c:a", "aac"],
      join(moviesRoot, messyMovie),
    ),
    ...episodes.map((episode, index) =>
      encode(
        [...testVideo(2, "160x90"), ...testAudio(2, 220 + index * 20), ...h264, "-c:a", "aac"],
        join(showsRoot, episode),
      ),
    ),
    image("red", "200x300", join(moviesRoot, "Big Buck Fixture (2008)/poster.jpg")),
    image("blue", "640x360", join(moviesRoot, "Big Buck Fixture (2008)/fanart.jpg")),
    image("green", "200x300", join(moviesRoot, "Remux Fixture (2015)/folder.jpg")),
    image("purple", "200x300", join(showsRoot, SHOW, "poster.png")),
    image("orange", "640x360", join(showsRoot, SHOW, "fanart.jpg")),
    image("yellow", "200x300", join(showsRoot, SHOW, "season01-poster.jpg")),
    image("gray", "200x300", join(showsRoot, SHOW, "Season 02/folder.jpg")),
    image(
      "white",
      "320x180",
      join(showsRoot, SHOW, "Season 01/Fixture Show - S01E01 - Pilot-thumb.jpg"),
    ),
  ]);

  await writeFile(join(moviesRoot, "Big Buck Fixture (2008)/movie.nfo"), MOVIE_NFO);
  await writeFile(join(showsRoot, SHOW, "tvshow.nfo"), SHOW_NFO);
  await writeFile(
    join(showsRoot, SHOW, "Season 01/Fixture Show - S01E01 - Pilot.nfo"),
    EPISODE_NFO,
  );

  return layout;
};

let cachedFixturePromise: Promise<CachedFixtures | undefined> | undefined;

const computeCacheKey = async (): Promise<string> => {
  const [source, resolvedFfmpeg, version] = await Promise.all([
    readFile(fileURLToPath(import.meta.url)),
    resolveExecutable(ffmpegPath),
    run(ffmpegPath, ["-version"]),
  ]);

  return createHash("sha256")
    .update(source)
    .update("\0")
    .update(resolvedFfmpeg)
    .update("\0")
    .update(version.stdout)
    .digest("hex")
    .slice(0, 16);
};

const ensureCachedFixtures = async (): Promise<CachedFixtures | undefined> => {
  const cacheBase = await ensurePrivateCacheBase();

  if (cacheBase === undefined) return undefined;

  const key = await computeCacheKey();
  const readyDir = join(cacheBase, key);
  const existing = await loadValidCacheEntry(readyDir);

  if (existing !== undefined) return existing;

  const staging = join(cacheBase, `.building-${String(process.pid)}-${randomUUID()}`);

  try {
    await buildFixtureLibrary(staging);
    const manifest = await listFiles(staging);
    await writeFile(join(staging, READY_SENTINEL), formatManifest(manifest));

    try {
      await rename(staging, readyDir);

      return { dir: readyDir, manifest };
    } catch {
      const winner = await loadValidCacheEntry(readyDir);

      if (winner !== undefined) {
        await rm(staging, { recursive: true, force: true });

        return winner;
      }

      await quarantineDir(cacheBase, readyDir);

      try {
        await rename(staging, readyDir);

        return { dir: readyDir, manifest };
      } catch {
        await rm(staging, { recursive: true, force: true });

        return await loadValidCacheEntry(readyDir);
      }
    }
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
};

const getCachedFixtures = (): Promise<CachedFixtures | undefined> =>
  (cachedFixturePromise ??= ensureCachedFixtures().catch((error) => {
    cachedFixturePromise = undefined;
    throw error;
  }));

/** Generates the fixture library under `root` and returns where everything went. */
export const generateFixtureLibrary = async (root: string): Promise<FixtureLibrary> => {
  if (process.env["LAR_FIXTURE_CACHE"] === "0") return buildFixtureLibrary(root);

  const cached = await getCachedFixtures();

  if (cached === undefined) return buildFixtureLibrary(root);

  try {
    await copyCachedBytes(cached, root);
  } catch {
    cachedFixturePromise = undefined;
    const rebuilt = await getCachedFixtures();

    if (rebuilt === undefined) return buildFixtureLibrary(root);

    await copyCachedBytes(rebuilt, root);
  }

  return fixtureLayout(root);
};

/** True when an ffmpeg binary can be started. */
export const ffmpegAvailable = async (): Promise<boolean> => {
  try {
    await run(ffmpegPath, ["-version"]);

    return true;
  } catch {
    return false;
  }
};

/** `unshare` flags for a new user and pid namespace, where this user may choose the next pid. */
export const ISOLATED_PIDS = ["--user", "--map-root-user", "--pid", "--fork", "--mount-proc"];

/** Whether this host lets an unprivileged user make that namespace, as Linux usually does. */
export const pidNamespacesAvailable = async (): Promise<boolean> => {
  try {
    await run("unshare", [...ISOLATED_PIDS, "true"]);

    return true;
  } catch {
    return false;
  }
};

/** Whether this ffmpeg can tone-map HDR on the CPU (`zscale` and `tonemap`). */
export const cpuToneMapAvailable = async (): Promise<boolean> => {
  try {
    const { stdout } = await run(ffmpegPath, ["-hide_banner", "-filters"]);

    return /\szscale\s/u.test(stdout) && /\stonemap\s/u.test(stdout);
  } catch {
    return false;
  }
};

/** One second of generated video uploaded to a device and encoded there, into the null output. */
const deviceEncodes = async (
  device: ReadonlyArray<string>,
  upload: string,
  encoder: string,
): Promise<boolean> => {
  try {
    await run(ffmpegPath, [
      "-hide_banner",
      "-nostdin",
      "-v",
      "error",
      ...device,
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x240:rate=10:duration=1",
      "-vf",
      upload,
      "-c:v",
      encoder,
      "-f",
      "null",
      "-",
    ]);

    return true;
  } catch {
    return false;
  }
};

/** True when `FFMPEG_PATH` (or `ffmpeg`) can encode with Intel QSV on `QSV_DEVICE`. */
export const qsvUsable = (): Promise<boolean> =>
  deviceEncodes(
    [
      "-init_hw_device",
      `qsv=hw,child_device=${process.env["QSV_DEVICE"] ?? "/dev/dri/renderD128"}`,
      "-filter_hw_device",
      "hw",
    ],
    "hwupload=extra_hw_frames=16,format=qsv",
    "h264_qsv",
  );

/** True when `FFMPEG_PATH` (or `ffmpeg`) can encode with VA-API on `VAAPI_DEVICE`. */
export const vaapiUsable = (): Promise<boolean> =>
  deviceEncodes(
    [
      "-init_hw_device",
      `vaapi=va:${process.env["VAAPI_DEVICE"] ?? "/dev/dri/renderD128"}`,
      "-filter_hw_device",
      "va",
    ],
    "format=nv12,hwupload",
    "h264_vaapi",
  );

/** Run the strict Ampere device checks, including rejection of AV1 encoding, on an RTX 3090. */
export const testRtx3090 = process.env["LAR_RTX_3090"] === "1";

/** Whether the selected FFmpeg can emit raw audio fingerprints. */
export const chromaprintAvailable = async (): Promise<boolean> => {
  if (!(await ffmpegAvailable())) return false;

  const { stdout } = await run(ffmpegPath, ["-hide_banner", "-muxers"]);

  return stdout.includes("chromaprint");
};

/** Three cuts share one opening song after different cold opens, without chapters or captions. */
export const generateIntroSeason = async (root: string): Promise<void> => {
  await Promise.all(
    [1, 2, 3].map((number) =>
      encode(
        [
          "-f",
          "lavfi",
          "-i",
          "color=navy:size=160x90:rate=2:duration=180",
          "-f",
          "lavfi",
          "-i",
          `aevalsrc=0.7*sin(2*PI*(280+137*sin(3*t))*t):s=24000:d=26,adelay=${String(number * 4000)}:all=1,apad=whole_dur=180`,
          ...h264,
          "-c:a",
          "flac",
        ],
        join(root, "Seaside (2026)", "Season 01", `Seaside - S01E0${String(number)}.mkv`),
      ),
    ),
  );
};
