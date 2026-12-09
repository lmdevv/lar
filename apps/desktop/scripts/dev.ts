import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";

import { parseAppId } from "../src/brands.ts";

/**
 * Builds the apps, then runs one in Electron from its folder in `dist/`, with any further
 * arguments passed on, such as `--user-data-dir=/tmp/lar` for a fresh first run.
 *
 * Electron's package fetches its binary on the first run. With `ELECTRON_OVERRIDE_DIST_PATH` set
 * to a folder holding an `electron` binary, such as nixpkgs' `electron/bin` on NixOS, where the
 * fetched binary can't run, it runs that one.
 *
 * Usage: `node scripts/dev.ts <movies|music> [electron arguments]`
 */
const [name = "", ...electronArguments] = process.argv.slice(2);

const id = parseAppId(name);

if (id === null) {
  console.error("Usage: node scripts/dev.ts <movies|music> [electron arguments]");
  process.exit(2);
}

const root = join(import.meta.dirname, "..");

execFileSync(process.execPath, [join(root, "scripts", "build.ts")], { stdio: "inherit" });

const cli = createRequire(import.meta.url).resolve("electron/cli.js");

spawn(process.execPath, [cli, join(root, "dist", id), ...electronArguments], {
  stdio: "inherit",
}).on("exit", (code) => {
  process.exitCode = code ?? 1;
});
