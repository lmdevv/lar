import { eslintCompatPlugin } from "@oxlint/plugins";

import { moviesWriterRule } from "./rules/movies-writer.ts";
import { musicWriterRule } from "./rules/music-writer.ts";
import { noDuplicateMobileCoreRule } from "./rules/no-duplicate-mobile-core.ts";
import { noDuplicateSharedUiRule } from "./rules/no-duplicate-shared-ui.ts";
import { noFlakyTestWaitsRule } from "./rules/no-flaky-test-waits.ts";
import { noHiddenFocusRingRule } from "./rules/no-hidden-focus-ring.ts";
import { noPreloadCurrentSessionRule } from "./rules/no-preload-current-session.ts";
import { noPrivilegedFsRule } from "./rules/no-privileged-fs.ts";

/** This repo's own Oxlint rules. */
const mediaPlugin = eslintCompatPlugin({
  meta: { name: "media" },
  rules: {
    "movies-writer": moviesWriterRule,
    "music-writer": musicWriterRule,
    "no-duplicate-mobile-core": noDuplicateMobileCoreRule,
    "no-duplicate-shared-ui": noDuplicateSharedUiRule,
    "no-flaky-test-waits": noFlakyTestWaitsRule,
    "no-hidden-focus-ring": noHiddenFocusRingRule,
    "no-preload-current-session": noPreloadCurrentSessionRule,
    "no-privileged-fs": noPrivilegedFsRule,
  },
});

export default mediaPlugin;
