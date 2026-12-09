import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";

import { noDuplicateSharedUiRule } from "./no-duplicate-shared-ui.ts";

RuleTester.describe = describe;
RuleTester.it = it;

new RuleTester().run("no-duplicate-shared-ui", noDuplicateSharedUiRule, {
  valid: [
    {
      code: `export function PlayerBar() { return null; }`,
      filename: "/repo/apps/web/music/src/components/player-bar.tsx",
    },
    {
      code: `export {};`,
      filename: "/repo/apps/web/music/src/components/sonner.test.tsx",
    },
  ],
  invalid: [
    {
      code: `export function Toaster() { return null; }`,
      filename: "/repo/apps/web/music/src/components/ui/sonner.tsx",
      errors: [{ messageId: "duplicate", data: { name: "sonner" } }],
    },
    {
      code: `export function Button() { return null; }`,
      filename: "/repo/apps/web/movies/src/components/button.tsx",
      errors: [{ messageId: "duplicate", data: { name: "button" } }],
    },
  ],
});
