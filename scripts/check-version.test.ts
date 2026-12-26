import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const scripts = ["check-version.sh", "release-only.sh", "set-release.sh"] as const;

/**
 * The environment without git's own variables. A commit hook sets them to this repository's index,
 * and the temporary repository's git calls must not reach it.
 */
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
);

/** A package's manifest, or an iOS app's `app.json`, which carries the release in `expo`. */
type Manifest =
  | { readonly name: string; readonly version: string }
  | { readonly expo: { readonly name: string; readonly version: string } };

const json = (manifest: Manifest): string => `${JSON.stringify(manifest, null, 2)}\n`;

/** One manifest of each kind check-version.sh reads, each carrying `version`, as written to disk. */
const manifests = (version: string) => ({
  "packages/platform/package.json": json({ name: "@lar-media/platform", version }),
  "apps/web/account/package.json": json({ name: "@lar-media/web-account", version }),
  "apps/mobile/movies/app.json": json({ expo: { name: "Lar Movies", version } }),
});

/**
 * Runs `use` in a temporary repository holding both scripts and `manifests(version)`, all tracked,
 * then removes it.
 */
const inRepository = <A>(version: string, use: (root: string) => A): A => {
  const root = mkdtempSync(join(tmpdir(), "check-version-"));

  try {
    mkdirSync(join(root, "scripts"));

    for (const script of scripts) {
      copyFileSync(fileURLToPath(new URL(script, import.meta.url)), join(root, "scripts", script));
    }

    for (const [path, text] of Object.entries(manifests(version))) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }

    execFileSync("git", ["init", "--quiet"], { cwd: root, env });
    execFileSync("git", ["add", "."], { cwd: root, env });

    return use(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const run = (root: string, script: (typeof scripts)[number], ...args: ReadonlyArray<string>) =>
  spawnSync(join(root, "scripts", script), args, { encoding: "utf8", env });

/** Whether check-version.sh passes in a repository whose manifests all carry `version`. */
const passes = (version: string): boolean =>
  inRepository(version, (root) => run(root, "check-version.sh").status === 0);

/** The manifests in `root`, as they are on disk. */
const onDisk = (root: string) =>
  Object.fromEntries(
    Object.keys(manifests("")).map((path) => [path, readFileSync(join(root, path), "utf8")]),
  );

// The same versions `Release` reads and refuses in packages/contracts/src/release.test.ts, so every
// version a release can carry is one the apps compare.
describe("check-version.sh", { timeout: 30_000 }, () => {
  it("passes a semantic version, pre-releases included", () => {
    for (const version of ["0.10.0-rc.1", "1.0.0-x-y"]) {
      expect([version, passes(version)]).toEqual([version, true]);
    }
  });

  it("refuses a version the apps can't read as a release", () => {
    for (const version of [
      "0.9",
      "01.9.0",
      "0.9.0-",
      "0.9.0-rc 1",
      "0.9.0-rc.01",
      "0.10.0-\u212A",
    ]) {
      expect([version, passes(version)]).toEqual([version, false]);
    }
  });
});

describe("set-release.sh", { timeout: 30_000 }, () => {
  it("stamps every manifest check-version.sh reads, and check-version.sh then reads it", () => {
    inRepository("0.11.1", (root) => {
      const stamped = run(root, "set-release.sh", "0.99.0");

      expect(stamped.status, stamped.stderr).toBe(0);
      expect(stamped.stdout).toBe("0.99.0\n");
      expect(onDisk(root)).toEqual(manifests("0.99.0"));
      expect(run(root, "check-version.sh", "v0.99.0").stdout).toBe("0.99.0\n");
    });
  });

  it("leaves every manifest as it was for a version check-version.sh refuses", () => {
    inRepository("0.11.1", (root) => {
      const refused = run(root, "set-release.sh", "0.99.0+build.1");

      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain("0.99.0+build.1 is not a semantic version");
      expect(onDisk(root)).toEqual(manifests("0.11.1"));
    });
  });
});

/** What release-only.sh exits with once `edit` has changed a stamped 0.11.1 and it is committed. */
const releaseOnly = (edit: (root: string) => void): number | null =>
  inRepository("0.11.1", (root) => {
    const git = (...args: ReadonlyArray<string>) =>
      execFileSync("git", ["-c", "user.name=lar", "-c", "user.email=lar@localhost", ...args], {
        cwd: root,
        env,
      });

    git("commit", "--quiet", "--message=base");
    run(root, "set-release.sh", "0.12.0");
    edit(root);
    git("add", ".");
    git("commit", "--quiet", "--message=release");

    return run(root, "release-only.sh", "HEAD^1").status;
  });

describe("release-only.sh", { timeout: 30_000 }, () => {
  it("passes a commit that only stamps a release", () => {
    expect(releaseOnly(() => undefined)).toBe(0);
  });

  it.each([
    ["adds a file", "notes.txt", "new"],
    ["changes the stamp script", "scripts/set-release.sh", "#!/bin/sh\n"],
    [
      "changes another field",
      "packages/platform/package.json",
      json({ name: "@lar-media/other", version: "0.12.0" }),
    ],
  ])("refuses a stamp that also %s", (_change, path, text) => {
    expect(releaseOnly((root) => writeFileSync(join(root, path), text))).not.toBe(0);
  });
});
