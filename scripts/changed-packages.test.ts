import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("changed-packages.sh", import.meta.url));

const workspaces = (args: ReadonlyArray<string>, input = ""): ReadonlyArray<string> =>
  execFileSync(script, args, { input, encoding: "utf8" })
    .split("\n")
    .filter((line) => line !== "");

const affected = (...paths: ReadonlyArray<string>): ReadonlyArray<string> =>
  workspaces(["-"], paths.join("\n"));

const everyPackage = [
  "apps/cli",
  "apps/docs",
  "apps/media",
  "apps/mobile/movies",
  "apps/mobile/music",
  "apps/web/account",
  "apps/web/movies",
  "apps/web/music",
  "packages/commands",
  "packages/config",
  "packages/contracts",
  "packages/mobile-core",
  "packages/platform",
  "packages/player",
  "packages/sdk",
  "packages/ui",
];

// Each call starts the script, two turbo processes, and node, which a loaded host can stretch past
// the default 5 s.
describe("changed-packages.sh", { timeout: 30_000 }, () => {
  it("affects nothing for a docs-only diff", () => {
    expect(affected("docs/operations.md", "README.md", "deploy/compose/README.md")).toEqual([]);
  });

  it("affects one app and nothing else when only that app changed", () => {
    expect(affected("apps/web/movies/src/main.tsx", "apps/web/movies/README.md")).toEqual([
      "apps/web/movies",
    ]);
  });

  it("affects a shared package and every package that depends on it", () => {
    expect(affected("packages/contracts/src/index.ts")).toEqual([
      "apps/cli",
      "apps/media",
      "apps/mobile/movies",
      "apps/mobile/music",
      "apps/web/account",
      "apps/web/movies",
      "apps/web/music",
      "packages/contracts",
      "packages/mobile-core",
      "packages/platform",
      "packages/player",
      "packages/sdk",
      "packages/ui",
    ]);
  });

  it("affects the music clients when only their player changed", () => {
    expect(affected("packages/player/src/engine.ts")).toEqual([
      "apps/mobile/music",
      "apps/web/music",
      "packages/player",
    ]);
  });

  it("affects both iOS apps when the core they share changed", () => {
    expect(affected("packages/mobile-core/src/sign-in.ts")).toEqual([
      "apps/mobile/movies",
      "apps/mobile/music",
      "packages/mobile-core",
    ]);
  });

  it("affects the root workspace and every package for a root config change", () => {
    expect(affected("tsconfig.json")).toEqual([".", ...everyPackage]);
    expect(affected("docs/operations.md", "pnpm-lock.yaml")).toEqual([".", ...everyPackage]);
  });

  it("affects the root workspace and every package for a CI change", () => {
    expect(affected(".github/workflows/ci.yml")).toEqual([".", ...everyPackage]);
    expect(affected(".github/actions/ffmpeg/action.yml")).toEqual([".", ...everyPackage]);
  });

  it("routes the NixOS module to the media service and the dev stack to the core", () => {
    expect(affected("nix/module.nix")).toEqual(["apps/media"]);
    expect(affected("scripts/dev-stack.sh")).toEqual(["packages/platform"]);
    expect(affected("deploy/functions-hash.sh")).toEqual(["packages/platform"]);
  });

  it("takes Vitest arguments after test and nowhere else", () => {
    expect(() =>
      execFileSync(script, ["-", "lint", "--project", "other"], { input: "", stdio: "pipe" }),
    ).toThrow(/usage/u);
  });

  it("lists every workspace for --all", () => {
    expect(workspaces(["--all"])).toEqual([".", ...everyPackage]);
  });
});
