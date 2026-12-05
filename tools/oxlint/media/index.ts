import { eslintCompatPlugin } from "@oxlint/plugins";

import { moviesWriterRule } from "./rules/movies-writer.ts";
import { musicWriterRule } from "./rules/music-writer.ts";
import { noHiddenFocusRingRule } from "./rules/no-hidden-focus-ring.ts";
import { noPreloadCurrentSessionRule } from "./rules/no-preload-current-session.ts";
import { noPrivilegedFsRule } from "./rules/no-privileged-fs.ts";

/** This repo's own Oxlint rules. */
const mediaPlugin = eslintCompatPlugin({
  meta: { name: "media" },
  rules: {
    "movies-writer": moviesWriterRule,
    "music-writer": musicWriterRule,
    "no-hidden-focus-ring": noHiddenFocusRingRule,
    "no-preload-current-session": noPreloadCurrentSessionRule,
    "no-privileged-fs": noPrivilegedFsRule,
  },
});

export default mediaPlugin;
