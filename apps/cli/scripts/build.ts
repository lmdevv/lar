import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { BuildOptions } from "esbuild";
import { build, context } from "esbuild";

import { writeThirdPartyLicenses } from "./licenses.ts";

const root = join(import.meta.dirname, "..");

const outdir = join(root, "dist");

const options: BuildOptions = {
  entryPoints: { lar: join(root, "src", "main.ts"), sdk: join(root, "src", "sdk.ts") },
  outdir,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  legalComments: "none",
  logLevel: "warning",
};

if (process.argv.includes("--watch")) {
  const watcher = await context({
    ...options,
    entryPoints: { lar: join(root, "src", "main.ts") },
    banner: { js: "#!/usr/bin/env node" },
  });

  await watcher.watch();
} else {
  // esbuild rewrites its outfile in place, so a CLI started while another build runs, as when two
  // test files build at once, could load half a file. Building beside it and renaming swaps the
  // whole file at once.
  const { metafile, outputFiles } = await build({ ...options, write: false, metafile: true });

  await mkdir(outdir, { recursive: true });

  await Promise.all(
    outputFiles.map(async (file) => {
      const temporary = `${file.path}.${process.pid}.tmp`;
      const cli = file.path === join(outdir, "lar.js");
      await writeFile(temporary, cli ? `#!/usr/bin/env node\n${file.text}` : file.contents, {
        mode: cli ? 0o755 : 0o644,
      });
      await rename(temporary, file.path);
    }),
  );

  await writeThirdPartyLicenses(metafile, join(outdir, "THIRD_PARTY_LICENSES.md"));
}
