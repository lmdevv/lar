import { join } from "node:path";
import { parseArgs } from "node:util";

import { Arch, DIR_TARGET, Platform, archFromString, build } from "electron-builder";
import type { Configuration } from "electron-builder";

import manifest from "../package.json" with { type: "json" };
import { BRANDS, parseAppId } from "../src/brands.ts";
import type { Brand } from "../src/brands.ts";

/**
 * Packs one app, built by `scripts/build.ts`, for the platform this runs on, into
 * `release/<app>/`:
 *
 * - macOS: a dmg and a zip for Apple silicon, signed ad hoc and not notarized.
 * - Windows: an x64 installer, unsigned.
 * - Linux: a deb for this machine's architecture. Its install makes Electron's sandbox helper
 *   setuid, which an AppImage can't, so an AppImage would run only with the sandbox off.
 *
 * `--dir` packs the app folder only, without installers, which is quicker to try.
 *
 * Usage: `node scripts/package.ts <movies|music> [--dir]`
 */
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { dir: { type: "boolean", default: false } },
});

const id = parseAppId(positionals[0] ?? "");

if (id === null || positionals.length !== 1) {
  console.error("Usage: node scripts/package.ts <movies|music> [--dir]");
  process.exit(2);
}

const root = join(import.meta.dirname, "..");

const brand = BRANDS[id];

const platform = Platform.current();

const icon = (file: string): string => join(root, "icons", brand.id, file);

const MAC_CATEGORIES: Readonly<Record<Brand["id"], string>> = {
  movies: "public.app-category.entertainment",
  music: "public.app-category.music",
};

const config: Configuration = {
  appId: brand.bundleId,
  productName: brand.name,
  electronVersion: manifest.devDependencies.electron,
  directories: { app: join(root, "dist", brand.id), output: join(root, "release", brand.id) },
  artifactName: "${name}-${version}-${os}-${arch}.${ext}",
  asar: true,
  npmRebuild: false,
  nodeGypRebuild: false,
  electronFuses: {
    runAsNode: false,
    enableCookieEncryption: true,
    enableNodeOptionsEnvironmentVariable: false,
    // Playwright drives the packaged app through the inspector, so the tests need this fuse.
    enableNodeCliInspectArguments: true,
    // Electron checks the archive's integrity on macOS and Windows only.
    enableEmbeddedAsarIntegrityValidation: platform !== Platform.LINUX,
    onlyLoadAppFromAsar: true,
  },
  mac: {
    icon: icon("mac.png"),
    category: MAC_CATEGORIES[brand.id],
    darkModeSupport: true,
    identity: "-",
    hardenedRuntime: false,
    notarize: false,
  },
  win: { icon: icon("windows.ico") },
  linux: {
    icon: icon("linux.png"),
    executableName: brand.executableName,
    category: "AudioVideo",
    synopsis: brand.description,
    maintainer: "Lar",
  },
  publish: null,
};

const INSTALLERS: ReadonlyMap<
  Platform,
  { readonly types: ReadonlyArray<string>; readonly arch: Arch }
> = new Map([
  [Platform.MAC, { types: ["dmg", "zip"], arch: Arch.arm64 }],
  [Platform.WINDOWS, { types: ["nsis"], arch: Arch.x64 }],
  [Platform.LINUX, { types: ["deb"], arch: archFromString(process.arch) }],
]);

const installers = INSTALLERS.get(platform);

if (installers === undefined) throw new Error(`No installers for ${platform.name}`);

const artifacts = await build({
  targets: platform.createTarget(values.dir ? DIR_TARGET : [...installers.types], installers.arch),
  config,
  publish: "never",
});

for (const artifact of artifacts) console.log(artifact);
