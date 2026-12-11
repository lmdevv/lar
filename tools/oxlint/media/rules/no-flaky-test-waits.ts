import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

const isMember = (node: ESTree.Node, object: string, property: string): boolean =>
  node.type === "MemberExpression" &&
  !node.computed &&
  node.object.type === "Identifier" &&
  node.object.name === object &&
  node.property.type === "Identifier" &&
  node.property.name === property;

const TIMER_PROMISES = new Set(["timers/promises", "node:timers/promises"]);

/** The names along a callee, such as `["it", "effect", "only"]` for `it.effect.only`. */
const calleePath = (node: ESTree.Node): ReadonlyArray<string> => {
  if (node.type === "Identifier") return [node.name];

  if (node.type === "MemberExpression" && !node.computed && node.property.type === "Identifier") {
    return [...calleePath(node.object), node.property.name];
  }

  return [];
};

/** Whether `node` runs inside an `it.effect` test, whose clock is the TestClock. */
const onTestClock = (node: ESTree.Node): boolean => {
  for (let ancestor = node.parent; ancestor !== null; ancestor = ancestor.parent) {
    if (ancestor.type !== "CallExpression") continue;

    const [test, ...modifiers] = calleePath(ancestor.callee);

    if ((test === "it" || test === "test") && modifiers.includes("effect")) return true;
  }

  return false;
};

const passedToClearTimeout = (identifier: ESTree.Node): boolean =>
  identifier.parent?.type === "CallExpression" &&
  identifier.parent.callee.type === "Identifier" &&
  identifier.parent.callee.name === "clearTimeout" &&
  identifier.parent.arguments[0] === identifier;

/** Forbid load-flaky test patterns: fixed sleeps in session and CLI tests, and concurrent password bursts. */
export const noFlakyTestWaitsRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Forbid fixed sleeps in account session and CLI tests, unannotated Promise.all password sign-in bursts, and duplicate inSequence helpers.",
    },
    messages: {
      fixedSleep:
        "Avoid fixed sleeps in tests: a loaded machine outlasts any delay. Wait for the event itself (a promise it settles, a child's output or exit, untilSignedInAs, untilStatus, a Deferred) or move time with TestClock.adjust.",
      concurrentPasswordSignIn:
        "Use inOrder from convex/core/lib/inOrder so password sign-ins do not contend on one rateLimits row under load (or mark an intentional single-bucket contention test with // CONCURRENCY: ...).",
      duplicateInSequence:
        "Import inOrder from convex/core/lib/inOrder instead of defining a duplicate inSequence helper.",
    },
  },
  create(context) {
    const file = context.filename.replaceAll("\\", "/");
    const inSleepFreeTests =
      /\/apps\/web\/account\/src\/session\/.*\.test\.tsx?$/u.test(file) ||
      /\/apps\/cli\/(?:.*\.test\.tsx?|src\/testing\/.*)$/u.test(file);
    const inPlatformTests = /\/packages\/platform\/test\//u.test(file);
    // Local names bound to timers/promises: its setTimeout, and the module itself.
    const promisedTimeouts = new Set<string>();
    const timerModules = new Set<string>();

    // A timer whose handle is kept and cleared bounds a wait, as a deadline, instead of making one.
    const isDeadline = (node: ESTree.CallExpression): boolean =>
      node.parent.type === "VariableDeclarator" &&
      context.sourceCode
        .getDeclaredVariables(node.parent)
        .some((variable) =>
          variable.references.some((reference) => passedToClearTimeout(reference.identifier)),
        );

    const isFixedSleep = (node: ESTree.CallExpression): boolean => {
      const [name, member, ...rest] = calleePath(node.callee);

      if (name === undefined || rest.length > 0) return false;

      if (member === undefined) {
        if (promisedTimeouts.has(name)) return true;

        return name === "setTimeout" && !isDeadline(node);
      }

      if (timerModules.has(name)) return member === "setTimeout";

      return name === "Effect" && member === "sleep" && !onTestClock(node);
    };

    return {
      ImportDeclaration(node) {
        if (!inSleepFreeTests || !TIMER_PROMISES.has(node.source.value)) return;

        for (const specifier of node.specifiers) {
          if (specifier.type !== "ImportSpecifier") {
            timerModules.add(specifier.local.name);
          } else if (
            specifier.imported.type === "Identifier" &&
            specifier.imported.name === "setTimeout"
          ) {
            promisedTimeouts.add(specifier.local.name);
          }
        }
      },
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
        if (inSleepFreeTests && isFixedSleep(node)) {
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
