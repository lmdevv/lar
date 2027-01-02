import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import mobileMovies from "../apps/mobile/movies/package.json" with { type: "json" };
import mobileMusic from "../apps/mobile/music/package.json" with { type: "json" };
import tvMovies from "../apps/tv/movies/package.json" with { type: "json" };
import tvMusic from "../apps/tv/music/package.json" with { type: "json" };

const script = fileURLToPath(new URL("tv-apps.sh", import.meta.url));

interface Scope {
  readonly bundle: ReadonlyArray<string>;
  readonly build: ReadonlyArray<string>;
}

const lines = ({ bundle, build }: Scope): string =>
  `bundle=${JSON.stringify(bundle)}\nbuild=${JSON.stringify(build)}\n`;

const scoped = (args: ReadonlyArray<string>, input = ""): string =>
  execFileSync(script, args, { input, encoding: "utf8" });

const scope = (...paths: ReadonlyArray<string>): string => scoped(["-"], paths.join("\n"));

const both = ["movies", "music"];

const cases: ReadonlyArray<readonly [string, Scope]> = [
  ["apps/web/movies/src/main.tsx", { bundle: [], build: [] }],
  ["apps/mobile/movies/src/app/_layout.tsx", { bundle: [], build: [] }],
  ["packages/mobile-core/src/shared-device.ts", { bundle: both, build: [] }],
  ["packages/tv-ui/src/layout.tsx", { bundle: both, build: [] }],
  ["packages/movies-core/src/player/capabilities.ts", { bundle: ["movies"], build: [] }],
  ["packages/music-core/src/player/native-engine.ts", { bundle: ["music"], build: [] }],
  ["apps/tv/movies/src/app/_layout.tsx", { bundle: ["movies"], build: [] }],
  ["apps/tv/music/src/app/now-playing.tsx", { bundle: ["music"], build: [] }],
  ["tsconfig.json", { bundle: both, build: [] }],
  ["scripts/tv-apps.test.ts", { bundle: both, build: [] }],
  ["packages/mobile-core/ios/VaultFiles.podspec", { bundle: both, build: both }],
  ["packages/movies-core/ios/HdrScreen.podspec", { bundle: ["movies"], build: ["movies"] }],
  ["packages/music-core/ios/MusicCore.podspec", { bundle: ["music"], build: ["music"] }],
  ["packages/music-core/expo-module.config.json", { bundle: ["music"], build: ["music"] }],
  ["apps/tv/movies/app.json", { bundle: ["movies"], build: ["movies"] }],
  ["apps/tv/music/package.json", { bundle: ["music"], build: ["music"] }],
  ["pnpm-lock.yaml", { bundle: both, build: both }],
  ["pnpm-workspace.yaml", { bundle: both, build: both }],
  ["scripts/tv-apps.sh", { bundle: both, build: both }],
  [".github/workflows/ci.yml", { bundle: both, build: both }],
];

const withApp = (files: Readonly<Record<string, string>>, folders: ReadonlyArray<string> = []) => {
  const root = mkdtempSync(join(tmpdir(), "tv-apps-"));

  try {
    mkdirSync(join(root, "scripts"));
    mkdirSync(join(root, "apps/tv/music"), { recursive: true });
    copyFileSync(script, join(root, "scripts/tv-apps.sh"));

    for (const [name, text] of Object.entries(files)) {
      writeFileSync(join(root, "apps/tv/music", name), text);
    }

    for (const name of folders) mkdirSync(join(root, "apps/tv/music", name));

    const { status, stdout, stderr } = spawnSync(join(root, "scripts/tv-apps.sh"), ["-"], {
      input: "",
      encoding: "utf8",
    });

    return { status, stdout, stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

type Plugin = string | readonly [string, { readonly isTV?: boolean }];

const withPlugins = (plugins: ReadonlyArray<Plugin>) =>
  withApp({ "app.json": JSON.stringify({ expo: { plugins } }) });

describe("tv-apps.sh", { timeout: 30_000 }, () => {
  it.each(cases)("scopes a diff only to %s", (path, expected) => {
    expect(scope(path)).toBe(lines(expected));
  });

  it("builds only for native paths in a mixed diff", () => {
    expect(
      scope(
        "docs/architecture.md",
        "packages/tv-ui/src/layout.tsx",
        "packages/music-core/ios/RemoteCommandsModule.swift",
      ),
    ).toBe(lines({ bundle: both, build: ["music"] }));
  });

  it("fails for an unlisted config plugin", () => {
    for (const plugin of ["./src/local-plugin.cjs", "expo-camera"]) {
      const { status, stderr } = withPlugins([
        ["@react-native-tvos/config-tv", { isTV: true }],
        "expo-router",
        plugin,
      ]);

      expect([plugin, status]).toEqual([plugin, 1]);
      expect(stderr).toContain(`apps/tv/music/app.json: the plugin "${plugin}"`);
    }
  });

  it("fails for a dynamic app config", () => {
    for (const name of ["app.config.js", "app.config.ts"]) {
      const { status, stderr } = withApp({
        "app.json": JSON.stringify({ expo: { plugins: ["expo-router"] } }),
        [name]: "",
      });

      expect([name, status]).toEqual([name, 1]);
      expect(stderr).toContain(`apps/tv/music/${name}: a dynamic config`);
    }
  });

  it("fails for non-ASCII or differently cased config filenames", () => {
    const upper = withApp({ "app.json": '{"expo":{}}', "APP.CONFIG.JSON": "{}" });

    expect(upper.status).toBe(1);
    expect(upper.stderr).toContain("apps/tv/music/APP.CONFIG.JSON: a dynamic config");

    const ligature = withApp({ "app.json": '{"expo":{}}', "app.con\uFB01g.json": "{}" });

    expect(ligature.status).toBe(1);
    expect(ligature.stderr).toContain("apps/tv/music/app.con\uFB01g.json: a name outside ASCII");
  });

  it("fails when an app workspace has no app.json", () => {
    const missing = withApp({});

    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("apps/tv/music: missing app.json");
  });

  it("scopes nothing for an empty diff and both apps for --all", () => {
    expect(scope()).toBe(lines({ bundle: [], build: [] }));
    expect(scoped(["--all"])).toBe(lines({ bundle: both, build: both }));
  });
});

// Two of react-native-tvos's podspecs ask Node for `react-native`, which finds the iPhone apps' copy.
// A Release build then looks for that copy's dependency archive, so both must be one version.
describe("React Native versions", () => {
  it.each([
    ["movies", tvMovies, mobileMovies],
    ["music", tvMusic, mobileMusic],
  ])("builds %s for Apple TV on the iPhone apps' version", (_app, tv, mobile) => {
    expect(tv.dependencies["react-native"]).toMatch(
      new RegExp(
        `^npm:react-native-tvos@${RegExp.escape(mobile.dependencies["react-native"])}-\\d+$`,
        "u",
      ),
    );
  });
});
