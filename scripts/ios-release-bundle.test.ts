import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("ios-release-bundle.sh", import.meta.url));

const root = fileURLToPath(new URL("..", import.meta.url));

const apps = globSync("apps/mobile/*/app.json", { cwd: root })
  .map((path) => basename(dirname(path)))
  .toSorted();

/** Stands in for Expo's bundler: it writes the app's folder and its arguments as the bundle. */
const EXPO_CLI = `
const { writeFileSync } = require("node:fs");
const { basename } = require("node:path");
const args = process.argv.slice(2);
const after = (name) => args[args.indexOf(name) + 1];
writeFileSync(after("--bundle-output"), basename(process.cwd()) + " " + basename(after("--entry-file")));
writeFileSync(after("--sourcemap-output"), "{}");
`;

/** What the script does for `app` in a repository with this one's apps and the stand-in bundler. */
const release = (app: string) => {
  const repo = mkdtempSync(join(tmpdir(), "ios-release-bundle-"));

  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  };

  try {
    mkdirSync(join(repo, "scripts"));
    copyFileSync(script, join(repo, "scripts/ios-release-bundle.sh"));

    for (const name of apps) write(`apps/mobile/${name}/app.json`, "{}");

    write("node_modules/expo/package.json", "{}");
    write("node_modules/expo/scripts/resolveAppEntry.js", 'console.log("/entry.js");');
    write("node_modules/@expo/cli/index.js", EXPO_CLI);

    const { status, stderr } = spawnSync(
      join(repo, "scripts/ios-release-bundle.sh"),
      [app, join(repo, "out")],
      { encoding: "utf8" },
    );

    return {
      status,
      stderr,
      bundle: status === 0 ? readFileSync(join(repo, "out/main.jsbundle"), "utf8") : null,
    };
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
};

describe("ios-release-bundle.sh", () => {
  it("knows the photos app", () => {
    expect(apps).toContain("photos");
  });

  it.each(apps)("bundles %s from its own folder", (app) => {
    expect(release(app)).toMatchObject({ status: 0, bundle: `${app} entry.js` });
  });

  it.each(["", "tv", "../web", "photos/src"])("refuses %j, naming the apps", (app) => {
    const { status, stderr } = release(app);

    expect(status).toBe(2);
    expect(stderr).toContain(`<${apps.join("|")}>`);
  });
});
