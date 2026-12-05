#!/usr/bin/env node
// Plays every song of the Formats album that `formats-probe` writes (the table in
// apps/media/src/music/testing/audio-formats.ts) on one side, through a listener's paths: the CLI's
// search reads what the scan stored, and the music web app plays each song and shows it in Now
// Playing, in a tab of its own beside the signed-in `music` page that loads afresh for each song,
// so each starts a new player.
// Prints one tab-separated row per format, writes the rows and a Now Playing screenshot per format
// to --out, and exits 1 when any row fails. verify-media.sh passes every flag.
//
//   formats-check.mjs --helper <verify-media.sh> --side S --out DIR
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { FORMATS_ALBUM } from "../../../../apps/media/src/music/testing/audio-formats.ts";

const { values: flags } = parseArgs({
  strict: true,
  options: {
    helper: { type: "string" },
    side: { type: "string" },
    out: { type: "string" },
  },
});

const PAGE = "formats";

// Runs one verify-media command on the side and answers its output. A failed command throws
// `label` and the first line of its error.
const helper = (label, command, ...args) => {
  const result = spawnSync("bash", [flags.helper, command, "--side", flags.side, ...args], {
    encoding: "utf8",
    timeout: 300_000,
  });
  if (result.status !== 0) {
    const said = `${result.stderr}\n${result.stdout}`.trim().split("\n").filter(Boolean);
    throw new Error(`${label}: ${said[0] ?? `exit ${result.status}`}`);
  }
  return result.stdout.trim();
};

const browser = (command, ...args) =>
  helper(`browser ${command}`, "browser", "--app", "music", "--page", PAGE, command, ...args);

// What the page's audio is for the song `trackId`: whether Media Source Extensions feed it or it
// plays a URL, its length, and the profiles (`p=`) of the song's streams the page asked for.
const audioOf = (trackId) => `(() => {
  const elements = [...new Set([...(window.mediaVerifyMedia ?? []), ...document.querySelectorAll("audio")])];
  const shown = elements.find((element) => !element.paused) ?? elements[0];
  const urls = performance.getEntriesByType("resource").map((entry) => entry.name);
  if (shown && !shown.currentSrc.startsWith("blob:")) urls.push(shown.currentSrc);
  const profiles = urls
    .map((url) => new URL(url, location.href))
    .filter((url) => url.pathname.endsWith("/music/stream/${trackId}"))
    .map((url) => url.searchParams.get("p") ?? "original");
  return {
    source: shown ? (shown.currentSrc.startsWith("blob:") ? "mse" : "file") : "none",
    seconds: shown ? (Number.isFinite(shown.duration) ? Math.round(shown.duration) : String(shown.duration)) : null,
    profiles: [...new Set(profiles)],
  };
})()`;

// Elapsed and remaining time beside Now Playing's seek bar, as `0:03` and `−0:26`.
const TIMES = /(\d+:\d{2})\s*−(\d+:\d{2})/u;

// Plays the song on the page and fills in what the listener sees and hears.
const play = (row, title, trackId) => {
  browser("open", "/search");
  browser("fill", "--role", "searchbox", "--name", "Search your library", "--value", title);
  browser("wait", "--role", "heading", "--name", "Top result");
  // Search can rank another format first, and a song row shows its play button to the pointer
  // only while hovered, so press Enter on the button as a keyboard listener does.
  browser("press", "--key", "Enter", "--role", "button", "--name", `Play ${title}`, "--exact", "--nth", "0");
  try {
    row.played = JSON.parse(browser("wait-audio", "--advance", "3")).seconds.toFixed(1);
  } catch {
    row.problems.push("no audio advance");
  }
  browser("click", "--role", "button", "--name", "Open Now Playing");
  browser("wait", "--role", "dialog", "--name", "Now Playing");
  const times = TIMES.exec(browser("text", "--role", "dialog", "--name", "Now Playing"));
  if (!times) row.problems.push("no times in Now Playing");
  else {
    row.nowPlaying = `${times[1]} −${times[2]}`;
    if (times[2] === "0:00") row.problems.push("0:00 remaining while playing");
  }
  const audio = JSON.parse(browser("eval", "--js", audioOf(trackId)));
  row.stream = `${audio.profiles.join(",") || "none"} (${audio.source}, ${audio.seconds ?? "?"} s)`;
  // The gapless player gives up on Media Source Extensions for the session when a fragmented
  // stream fails, and HTML audio asks for the song again.
  const fallback = audio.profiles.find((profile) => !profile.startsWith("fmp4-"));
  if (fallback && audio.profiles.some((profile) => profile.startsWith("fmp4-"))) {
    row.problems.push(`the gapless player failed and fell back to ${fallback}`);
  }
};

const check = (song) => {
  const { format } = song;
  // A song whose tags the scan can't read takes its title from its file name.
  const title = format.readsTags ? song.title : song.name.slice(0, song.name.lastIndexOf("."));
  const row = { file: song.name, codec: "", durationMs: "", played: "", nowPlaying: "", stream: "", problems: [] };
  try {
    const found = JSON.parse(helper("music library search", "cli", "--", "music", "library", "search", title)).tracks.find(
      (track) => track.title === title,
    );
    if (!found) {
      row.problems.push(`no song titled ${title} in search`);
      return row;
    }
    row.codec = found.codec;
    row.durationMs = String(found.durationMs);
    if (found.codec !== format.codec) row.problems.push(`codec is not ${format.codec}`);
    if (!(found.durationMs > 0)) row.problems.push("no length");
    play(row, title, found.id);
  } catch (error) {
    row.problems.push(error.message);
  }
  try {
    browser("screenshot", "--path", join(flags.out, `${song.name.replace(" ", "-")}.png`));
  } catch (error) {
    row.problems.push(error.message);
  }
  return row;
};

const verdict = (row, song) => {
  if (row.problems.length > 0) return `FAIL: ${row.problems.join("; ")}`;
  return song.format.readsTags ? "ok" : "ok (no tags read; titled by file name)";
};

mkdirSync(flags.out, { recursive: true });
const lines = [["file", "codec", "durationMs", "played", "now playing", "stream", "verdict"].join("\t")];
console.log(lines[0]);
let failed = 0;
try {
  // A tab shares the `music` page's sign-in: a fresh sign-in per run would spend Lucía's password
  // attempts, which the core limits to 10 an hour.
  browser("open", "/search", "--tab-of", "music");
  for (const song of FORMATS_ALBUM) {
    const row = check(song);
    if (row.problems.length > 0) failed += 1;
    const line = [row.file, row.codec, row.durationMs, row.played, row.nowPlaying, row.stream, verdict(row, song)].join("\t");
    lines.push(line);
    console.log(line);
  }
} finally {
  try {
    browser("close-page");
  } catch {
    // A tab that failed to open has nothing to close.
  }
}
writeFileSync(join(flags.out, "formats.tsv"), `${lines.join("\n")}\n`);
process.stderr.write(`formats-check: ${FORMATS_ALBUM.length - failed} of ${FORMATS_ALBUM.length} formats pass; rows and screenshots in ${flags.out}\n`);
process.exitCode = failed > 0 ? 1 : 0;
