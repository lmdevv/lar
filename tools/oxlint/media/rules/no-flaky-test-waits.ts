import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

const isMember = (node: ESTree.Node, object: string, property: string): boolean =>
  node.type === "MemberExpression" &&
  !node.computed &&
  node.object.type === "Identifier" &&
  node.object.name === object &&
  node.property.type === "Identifier" &&
  node.property.name === property;

/** Forbid load-flaky test patterns: fixed sleeps in session tests and concurrent password bursts. */
export const noFlakyTestWaitsRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Forbid fixed sleeps in account session tests, unannotated Promise.all password sign-in bursts, and duplicate inSequence helpers.",
    },
    messages: {
      fixedSleep:
        "Avoid fixed sleeps in session tests; wait deterministically with untilSignedInAs, untilStatus, Deferred, or TestClock.adjust.",
      concurrentPasswordSignIn:
        "Use inOrder from convex/core/lib/inOrder so password sign-ins do not contend on one rateLimits row under load (or mark an intentional single-bucket contention test with // CONCURRENCY: ...).",
      duplicateInSequence:
        "Import inOrder from convex/core/lib/inOrder instead of defining a duplicate inSequence helper.",
    },
  },
  create(context) {
    const file = context.filename.replaceAll("\\", "/");
    const inSessionTests = /\/apps\/web\/account\/src\/session\/.*\.test\.tsx?$/u.test(file);
    const inPlatformTests = /\/packages\/platform\/test\//u.test(file);

    return {
      VariableDeclarator(node) {
        if (inPlatformTests && node.id.type === "Identifier" && node.id.name === "inSequence") {
          context.report({ node, messageId: "duplicateInSequence" });
        }
      },
      FunctionDeclaration(node) {
        if (inPlatformTests && node.id?.name === "inSequence") {
          context.report({ node, messageId: "duplicateInSequence" });
        }
      },
      CallExpression(node) {
        if (
          inSessionTests &&
          ((node.callee.type === "Identifier" && node.callee.name === "setTimeout") ||
            isMember(node.callee, "Effect", "sleep"))
        ) {
          context.report({ node, messageId: "fixedSleep" });

          return;
        }

        if (!inPlatformTests || !isMember(node.callee, "Promise", "all")) return;

        const text = context.sourceCode.getText(node);

        if (!/\bsignIn\s*\([^)]*["']password["']/u.test(text)) return;

        const start = node.range[0];
        const before = context.sourceCode.text.slice(Math.max(0, start - 240), start);

        if (/\/\/\s*CONCURRENCY:/u.test(before)) return;

        context.report({ node, messageId: "concurrentPasswordSignIn" });
      },
    };
  },
});
