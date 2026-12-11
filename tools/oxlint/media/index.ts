import { eslintCompatPlugin } from "@oxlint/plugins";

import { moviesWriterRule } from "./rules/movies-writer.ts";
import { musicWriterRule } from "./rules/music-writer.ts";
import { noChangeArrayByCopyRule } from "./rules/no-change-array-by-copy.ts";
import { noDuplicateSharedUiRule } from "./rules/no-duplicate-shared-ui.ts";
import { noFlakyTestWaitsRule } from "./rules/no-flaky-test-waits.ts";
import { noHiddenFocusRingRule } from "./rules/no-hidden-focus-ring.ts";
import { noPreloadCurrentSessionRule } from "./rules/no-preload-current-session.ts";
import { noPrivilegedFsRule } from "./rules/no-privileged-fs.ts";
import { overlayFocusReturnRule } from "./rules/overlay-focus-return.ts";
import { redactedSecretConfigRule } from "./rules/redacted-secret-config.ts";

/** This repo's own Oxlint rules. */
const mediaPlugin = eslintCompatPlugin({
  meta: { name: "media" },
  rules: {
    "movies-writer": moviesWriterRule,
    "music-writer": musicWriterRule,
    "no-change-array-by-copy": noChangeArrayByCopyRule,
    "no-duplicate-shared-ui": noDuplicateSharedUiRule,
    "no-flaky-test-waits": noFlakyTestWaitsRule,
    "no-hidden-focus-ring": noHiddenFocusRingRule,
    "no-preload-current-session": noPreloadCurrentSessionRule,
    "no-privileged-fs": noPrivilegedFsRule,
    "overlay-focus-return": overlayFocusReturnRule,
    "redacted-secret-config": redactedSecretConfigRule,
  },
});

export default mediaPlugin;
