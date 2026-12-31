import { readdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import type { AstroIntegration } from "astro";

/** Cloudflare Workers static assets allow at most 100 rules in `_headers`. */
const MAX_HEADER_RULES = 100;

const IMMUTABLE_CACHE = "Cache-Control: public, max-age=31536000, immutable";

const HASHED_ASSET =
  /^\/(?:_astro\/.+|pagefind\/(?:fragment|index)\/.+|pagefind\/[^/]+\.pf_meta)$/u;

/** Whether `assetPath` is a content-hashed build artifact safe to cache as immutable. */
export const isImmutableAssetPath = (assetPath: string): boolean => HASHED_ASSET.test(assetPath);

/**
 * Builds Cloudflare's `_headers` text listing each exact hashed asset path. Naming exact files
 * avoids wildcards that would also mark 404 responses under those directories as immutable.
 */
export const renderImmutableHeaders = (assetPaths: ReadonlyArray<string>): string => {
  const immutable = [...new Set(assetPaths.filter(isImmutableAssetPath))].toSorted();

  if (immutable.length > MAX_HEADER_RULES) {
    throw new Error(
      `Cloudflare _headers allows at most ${MAX_HEADER_RULES} rules; found ${immutable.length} immutable assets`,
    );
  }

  return `${immutable.map((assetPath) => `${assetPath}\n  ${IMMUTABLE_CACHE}`).join("\n\n")}\n`;
};

const listPaths = async (directory: string, prefix = ""): Promise<ReadonlyArray<string>> => {
  const entries = await readdir(directory, { withFileTypes: true });

  const nested = await Promise.all(
    entries.map(async (entry) => {
      const next = `${prefix}/${entry.name}`;

      return entry.isDirectory() ? listPaths(`${directory}/${entry.name}`, next) : [next];
    }),
  );

  return nested.flat();
};

/**
 * Astro integration that writes `dist/_headers` after Starlight and Pagefind finish emitting files.
 */
export const immutableHeaders = (): AstroIntegration => ({
  name: "lar-docs-headers",
  hooks: {
    "astro:build:done": async ({ dir }) => {
      const outDir = fileURLToPath(dir);
      const assetPaths = await listPaths(outDir);

      await writeFile(`${outDir}/_headers`, renderImmutableHeaders(assetPaths), "utf8");
    },
  },
});
