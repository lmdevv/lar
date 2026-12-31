import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("ios-apps.sh", import.meta.url));

interface Scope {
  readonly bundle: ReadonlyArray<string>;
  readonly build: ReadonlyArray<string>;
}

// The two step-output lines the script prints for a scope.
const lines = ({ bundle, build }: Scope): string =>
  `bundle=${JSON.stringify(bundle)}\nbuild=${JSON.stringify(build)}\n`;

const scoped = (args: ReadonlyArray<string>, input = ""): string =>
  execFileSync(script, args, { input, encoding: "utf8" });

const scope = (...paths: ReadonlyArray<string>): string => scoped(["-"], paths.join("\n"));

const all = ["movies", "music", "photos"];

// Each case: a diff touching only this path, the apps CI bundles, and the apps it builds natively.
const cases: ReadonlyArray<readonly [string, Scope]> = [
  ["apps/web/movies/src/main.tsx", { bundle: [], build: [] }],
  ["packages/mobile-core/src/sign-in.ts", { bundle: all, build: [] }],
  ["apps/mobile/movies/src/app/_layout.tsx", { bundle: ["movies"], build: [] }],
  ["packages/ui/src/styles/music.css", { bundle: ["music"], build: [] }],
  ["packages/config/tsconfig.base.json", { bundle: all, build: [] }],
  ["apps/mobile/music/README.md", { bundle: ["music"], build: [] }],
  ["apps/mobile/photos/src/app/_layout.tsx", { bundle: ["photos"], build: [] }],
  ["tsconfig.json", { bundle: all, build: [] }],
  ["tools/oxlint/media/rules/music-writer.ts", { bundle: all, build: [] }],
  ["scripts/ios-apps.test.ts", { bundle: all, build: [] }],
  ["packages/player/ios/Player.podspec", { bundle: ["music"], build: ["music"] }],
  ["packages/mobile-core/plugin/src/index.ts", { bundle: all, build: all }],
  ["packages/mobile-core/src/native/Clock.swift", { bundle: all, build: all }],
  ["packages/player/react-native.config.ts", { bundle: ["music"], build: ["music"] }],
  ["packages/mobile-core/app.plugin.ts", { bundle: all, build: all }],
  ["apps/mobile/movies/metro.config.js", { bundle: ["movies"], build: ["movies"] }],
  ["apps/mobile/movies/package.json", { bundle: ["movies"], build: ["movies"] }],
  ["pnpm-lock.yaml", { bundle: all, build: all }],
  ["scripts/ios-apps.sh", { bundle: all, build: all }],
  [".github/workflows/ci.yml", { bundle: all, build: all }],
  ["apps/mobile/music/app.json", { bundle: ["music"], build: ["music"] }],
  ["apps/mobile/photos/app.json", { bundle: ["photos"], build: ["photos"] }],
  ["pnpm-workspace.yaml", { bundle: all, build: all }],
  ["packages/mobile-core/src/native/expo-module.config.json", { bundle: all, build: all }],
  [
    "apps/mobile/music/modules/vault-files/expo-module.config.json",
    { bundle: ["music"], build: ["music"] },
  ],
  ["apps/mobile/music/modules/vault-files/index.ts", { bundle: ["music"], build: ["music"] }],
  [
    "apps/mobile/movies/assets/fonts/InterTight-Bold.ttf",
    { bundle: ["movies"], build: ["movies"] },
  ],
  ["patches/react-native@0.88.0.patch", { bundle: all, build: all }],
  [".github/actions/ffmpeg/action.yml", { bundle: all, build: all }],
  ["scripts/changed-packages.sh", { bundle: all, build: all }],
];

/** What the script exits with and prints in a repository whose one app holds `files` and `folders`. */
const withApp = (files: Readonly<Record<string, string>>, folders: ReadonlyArray<string> = []) => {
  const root = mkdtempSync(join(tmpdir(), "ios-apps-"));

  try {
    mkdirSync(join(root, "scripts"));
    mkdirSync(join(root, "apps/mobile/music"), { recursive: true });
    copyFileSync(script, join(root, "scripts/ios-apps.sh"));

    for (const [name, text] of Object.entries(files)) {
      writeFileSync(join(root, "apps/mobile/music", name), text);
    }

    for (const name of folders) mkdirSync(join(root, "apps/mobile/music", name));

    const { status, stdout, stderr } = spawnSync(join(root, "scripts/ios-apps.sh"), ["-"], {
      input: "",
      encoding: "utf8",
    });

    return { status, stdout, stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

type Plugin = string | readonly [string, Readonly<Record<string, never>>];

const withPlugins = (
  plugins: ReadonlyArray<Plugin | readonly [string, { fonts: ReadonlyArray<string> }]>,
) => withApp({ "app.json": JSON.stringify({ expo: { plugins } }) });

// Each call starts the script, which runs changed-packages.sh twice, which each start turbo and node.
describe("ios-apps.sh", { timeout: 30_000 }, () => {
  it.each(cases)("scopes a diff only to %s", (path, expected) => {
    expect(scope(path)).toBe(lines(expected));
  });

  it("builds only for the paths that reach native code in a mixed diff", () => {
    expect(
      scope(
        "docs/development.md",
        "packages/mobile-core/src/sign-in.ts",
        "apps/mobile/music/modules/vault-files/ios/VaultFilesModule.swift",
      ),
    ).toBe(lines({ bundle: all, build: ["music"] }));
  });

  it("fails for a config plugin that is not on its list, however it is named", () => {
    for (const plugin of ["./src/with-local-config.cjs", "@lar-media/mobile-core"]) {
      for (const entry of [plugin, [plugin, {}] as const] satisfies ReadonlyArray<Plugin>) {
        const { status, stderr } = withPlugins([
          "expo-router",
          ["expo-font", { fonts: [] }],
          entry,
        ]);

        expect([plugin, status]).toEqual([plugin, 1]);
        expect(stderr).toContain(`apps/mobile/music/app.json: the plugin "${plugin}"`);
      }
    }
  });

  it("fails for a dynamic app config, which can register any plugin", () => {
    for (const name of ["app.config.js", "app.config.ts"]) {
      const { status, stderr } = withApp({
        "app.json": JSON.stringify({ expo: { plugins: ["expo-router"] } }),
        [name]: "",
      });

      expect([name, status]).toEqual([name, 1]);
      expect(stderr).toContain(`apps/mobile/music/${name}: a dynamic config`);
    }
  });

  it("fails for a config file named in another case, which macOS reads as the config", () => {
    const upper = withApp({ "app.json": '{"expo":{}}', "APP.CONFIG.JSON": "{}" });

    expect(upper.status).toBe(1);
    expect(upper.stderr).toContain("apps/mobile/music/APP.CONFIG.JSON: a dynamic config");

    const renamed = withApp({ "App.json": '{"expo":{"plugins":["./src/local.cjs"]}}' });

    expect(renamed.status).toBe(1);
    expect(renamed.stderr).toContain("apps/mobile/music/App.json: app.json under another spelling");
  });

  it("fails for a name outside ASCII, which macOS can read as a config", () => {
    // U+FB01 LATIN SMALL LIGATURE FI and U+017F LATIN SMALL LETTER LONG S.
    for (const name of ["app.con\uFB01g.json", "app.j\u017Fon"]) {
      const { status, stderr } = withApp({ "app.json": '{"expo":{}}', [name]: "{}" });

      expect([name, status]).toEqual([name, 1]);
      expect(stderr).toContain(`apps/mobile/music/${name}: a name outside ASCII`);
    }
  });

  it("fails for a dynamic config folder", () => {
    const root = withApp({ "app.json": '{"expo":{}}' }, ["app.config"]);

    expect(root.status).toBe(1);
    expect(root.stderr).toContain("apps/mobile/music/app.config: a dynamic config");
  });

  it("fails for an app.json it does not fully read", () => {
    const unread: ReadonlyArray<readonly [string, string]> = [
      ['{ /* JSON5 */ "expo": { "plugins": ["./src/local.cjs"] } }', "not plain JSON"],
      ['{"name":"music","plugins":["./src/local.cjs"]}', "no expo object"],
      ["null", "no expo object"],
      ['{"expo":{"plugins":{}}}', "plugins is not a list"],
    ];

    for (const [config, reason] of unread) {
      const { status, stderr } = withApp({ "app.json": config });

      expect([config, status]).toEqual([config, 1]);
      expect(stderr).toContain(`apps/mobile/music/app.json: ${reason}`);
    }
  });

  it("stops when a lookup fails, and prints no scope", () => {
    // The config passes; this repository has no changed-packages.sh for the lookup to run.
    for (const config of ['{"expo":{}}', '{"expo":{"plugins":["expo-router"]}}']) {
      const { status, stdout, stderr } = withApp({ "app.json": config });

      expect([config, status === 0, stdout]).toEqual([config, false, ""]);
      expect(stderr).not.toContain("an app config may run code");
    }
  });

  it("scopes nothing for an empty diff", () => {
    expect(scope()).toBe(lines({ bundle: [], build: [] }));
  });

  it("bundles and builds every app for --all", () => {
    expect(scoped(["--all"])).toBe(lines({ bundle: all, build: all }));
  });
});
