import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";

import { noFlakyTestWaitsRule } from "./no-flaky-test-waits.ts";

RuleTester.describe = describe;
RuleTester.it = it;

const sessionTest = "/repo/apps/web/account/src/session/shared-session.test.ts";
const platformTest = "/repo/packages/platform/test/core/accounts/owner.test.ts";
const cliTest = "/repo/apps/cli/src/binary.test.ts";
const cliHelper = "/repo/apps/cli/src/testing/process.ts";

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
    {
      code: `const timedOut = setTimeout(() => child.kill(), 10_000);\ntry { await done; } finally { clearTimeout(timedOut); }`,
      filename: cliTest,
    },
    {
      code: `it.effect("renews", () => Effect.gen(function* () { yield* Effect.forkChild(Effect.sleep("1 minute")); yield* TestClock.adjust("1 minute"); }));`,
      filename: cliTest,
    },
    { code: `setTimeout(retry, 1_000);`, filename: "/repo/apps/cli/src/server-release.ts" },
    {
      code: `await new Promise((resolve) => setTimeout(resolve, 200));`,
      filename: "/repo/apps/media/src/playback/stream-sessions.test.ts",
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
    {
      code: `child.stdin.write(first);\nawait new Promise((resolve) => setTimeout(resolve, 200));\nchild.stdin.end(second);`,
      filename: cliTest,
      errors: [{ messageId: "fixedSleep" }],
    },
    {
      code: `response.write(record, () => setTimeout(() => response.end(), 50));`,
      filename: cliTest,
      errors: [{ messageId: "fixedSleep" }],
    },
    {
      code: `await new Promise((resolve) => { const settled = setTimeout(resolve, 200); });`,
      filename: cliTest,
      errors: [{ messageId: "fixedSleep" }],
    },
    {
      code: `import { setTimeout as sleep } from "node:timers/promises";\nawait sleep(200);`,
      filename: cliTest,
      errors: [{ messageId: "fixedSleep" }],
    },
    {
      code: `import * as timers from "timers/promises";\nawait timers.setTimeout(200);`,
      filename: cliTest,
      errors: [{ messageId: "fixedSleep" }],
    },
    {
      code: `it.live("renews", () => Effect.sleep("200 millis"));`,
      filename: cliTest,
      errors: [{ messageId: "fixedSleep" }],
    },
    {
      code: `it("renews", async () => { await Effect.runPromise(Effect.sleep(200)); });`,
      filename: cliTest,
      errors: [{ messageId: "fixedSleep" }],
    },
    {
      code: `await new Promise((resolve) => setTimeout(resolve, 50));`,
      filename: cliHelper,
      errors: [{ messageId: "fixedSleep" }],
    },
  ],
});
