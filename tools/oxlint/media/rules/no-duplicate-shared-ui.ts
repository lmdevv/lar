import { readdirSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

import { defineRule } from "@oxlint/plugins";

const stemOf = (name: string): string => name.replace(/\.(?:ts|tsx)$/u, "");

const sharedComponents = new Set(
  readdirSync(fileURLToPath(new URL("../../../../packages/ui/src/components", import.meta.url)))
    .filter((name) => /\.(?:ts|tsx)$/u.test(name) && !/\.test\.tsx?$/u.test(name))
    .map(stemOf),
);

/** Forbid app-local component files that duplicate a shared component in `@lar-media/ui`. */
export const noDuplicateSharedUiRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Forbid app-local copies of components already provided by @lar-media/ui.",
    },
    messages: {
      duplicate:
        "Duplicates @lar-media/ui/components/{{name}}. Import from @lar-media/ui/components/{{name}} instead of keeping an app-local copy.",
    },
  },
  create(context) {
    return {
      Program(node) {
        const name = stemOf(basename(context.filename));

        if (!sharedComponents.has(name)) return;
        context.report({ node, messageId: "duplicate", data: { name } });
      },
    };
  },
});
