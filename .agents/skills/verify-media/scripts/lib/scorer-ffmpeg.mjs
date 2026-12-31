// Importing this checks, before a test file runs anything, that `ffmpeg` can score pictures with
// libvmaf, and ends the file with what to do when it can't: the distributions' own ffmpeg often
// lacks it. FFMPEG_PATH names another ffmpeg, whose folder then goes first on PATH.
import { spawnSync } from "node:child_process";
import { basename, dirname } from "node:path";

const named = process.env.FFMPEG_PATH;
if (named && basename(named) === "ffmpeg") process.env.PATH = `${dirname(named)}:${process.env.PATH}`;

const { status, stdout } = spawnSync("ffmpeg", ["-hide_banner", "-filters"], { encoding: "utf8" });
if (status !== 0 || !/^ \S+ libvmaf /mu.test(stdout)) {
  console.error(
    [
      status === 0 ? "This ffmpeg has no libvmaf, which these tests score pictures with." : "These tests need ffmpeg, and it did not run.",
      "Run them in the dev shell: nix develop -c node --test .agents/skills/verify-media/scripts/*.test.mjs",
      "Or name an ffmpeg-full build's binary, called ffmpeg, in FFMPEG_PATH.",
    ].join("\n"),
  );
  process.exit(1);
}
