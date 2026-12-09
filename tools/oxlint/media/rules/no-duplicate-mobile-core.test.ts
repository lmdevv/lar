import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";

import { noDuplicateMobileCoreRule } from "./no-duplicate-mobile-core.ts";

RuleTester.describe = describe;
RuleTester.it = it;

new RuleTester().run("no-duplicate-mobile-core", noDuplicateMobileCoreRule, {
  valid: [
    {
      code: `export { sameServer } from "@lar-media/mobile-core/server";`,
      filename: "/repo/apps/mobile/movies/src/lib/invite-link.ts",
    },
    {
      code: `export default function SignIn() { return null; }`,
      filename: "/repo/apps/mobile/music/src/app/(entry)/sign-in.tsx",
    },
  ],
  invalid: [
    {
      code: `export const codeGroups = () => [];`,
      filename: "/repo/apps/mobile/music/src/lib/device-code.ts",
      errors: [{ messageId: "duplicateFile", data: { name: "device-code" } }],
    },
    {
      code: `export const signedInChoice = () => ({ kind: "wait" });`,
      filename: "/repo/apps/mobile/movies/src/session/invite-step.ts",
      errors: [{ messageId: "duplicateExport" }],
    },
    {
      code: `const expired = tag === "DeviceSignInRefused";`,
      filename: "/repo/apps/mobile/movies/src/app/sign-in-code.tsx",
      errors: [{ messageId: "deviceSignInRefused" }],
    },
  ],
});
