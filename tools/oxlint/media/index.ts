import { eslintCompatPlugin } from "@oxlint/plugins";

import { moviesWriterRule } from "./rules/movies-writer.ts";
import { musicWriterRule } from "./rules/music-writer.ts";
import { noPrivilegedFsRule } from "./rules/no-privileged-fs.ts";

/** This repo's own Oxlint rules. */
const mediaPlugin = eslintCompatPlugin({
  meta: { name: "media" },
  rules: {
    "movies-writer": moviesWriterRule,
    "music-writer": musicWriterRule,
    "no-privileged-fs": noPrivilegedFsRule,
  },
});

export default mediaPlugin;
