import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";

import { noFlakyTestWaitsRule } from "./no-flaky-test-waits.ts";

RuleTester.describe = describe;
RuleTester.it = it;

const sessionTest = "/repo/apps/web/account/src/session/shared-session.test.ts";
const platformTest = "/repo/packages/platform/test/core/accounts/owner.test.ts";

new RuleTester().run("no-flaky-test-waits", noFlakyTestWaitsRule, {
  valid: [
    { code: `yield* TestClock.adjust(1_500);`, filename: sessionTest },
    {
      code: `await inOrder(tries, () => signIn(stack, "password", { username, password }));`,
      filename: platformTest,
    },
    {
      code: `// CONCURRENCY: races twenty writers on one bucket\nawait Promise.all(Array.from({ length: 20 }, () => signIn(stack, "password", { username, password })));`,
      filename: platformTest,
    },
  ],
  invalid: [
    {
      code: `const settle = Effect.sleep(20);`,
      filename: sessionTest,
      errors: [{ messageId: "fixedSleep" }],
    },
    {
      code: `await Promise.all(Array.from({ length: 10 }, () => signIn(stack, "password", { username, password })));`,
      filename: platformTest,
      errors: [{ messageId: "concurrentPasswordSignIn" }],
    },
    {
      code: `const inSequence = async () => [];`,
      filename: platformTest,
      errors: [{ messageId: "duplicateInSequence" }],
    },
  ],
});
