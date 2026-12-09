import { cp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { build as bundle } from "esbuild";
import { build as buildPage } from "vite";

import manifest from "../package.json" with { type: "json" };
import { APP_IDS, BRANDS } from "../src/brands.ts";
import type { AppId } from "../src/brands.ts";

/**
 * Builds each app into its own folder, `dist/<app>/`, the folder Electron runs and electron-builder
 * packs as it is: its package.json, the main process and preload as one CommonJS file each, and
 * the setup page. Everything is bundled, so the folder needs no node_modules.
 */
const root = join(import.meta.dirname, "..");

const dist = join(root, "dist");

const setupPage = join(dist, "setup");

await rm(dist, { recursive: true, force: true });

await buildPage({ configFile: join(root, "vite.config.ts"), logLevel: "warn" });

const buildApp = async (id: AppId): Promise<void> => {
  const brand = BRANDS[id];
  const folder = join(dist, id);

  await bundle({
    entryPoints: {
      main: join(root, "src", `${id}.ts`),
      preload: join(root, "src", "preload.ts"),
    },
    outdir: folder,
    outExtension: { ".js": ".cjs" },
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    external: ["electron"],
    legalComments: "none",
    logLevel: "warning",
  });

  await cp(setupPage, join(folder, "setup"), { recursive: true });

  const appManifest = {
    name: brand.executableName,
    productName: brand.name,
    version: manifest.version,
    description: brand.description,
    license: "MIT",
    author: "Lar",
    homepage: "https://github.com/lmdevv/lar",
    main: "main.cjs",
  };

  await writeFile(join(folder, "package.json"), `${JSON.stringify(appManifest, null, 2)}\n`);
};

await Promise.all(APP_IDS.map(buildApp));

await rm(setupPage, { recursive: true });
