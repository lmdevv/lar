import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

/** The change-array-by-copy methods. */
const COPYING_METHODS: ReadonlySet<string> = new Set(["toSorted", "toReversed", "toSpliced", "with"]);

const calledName = (callee: ESTree.Node): string | null => {
  if (callee.type !== "MemberExpression") return null;

  const { property, computed } = callee;

  if (!computed && property.type === "Identifier") return property.name;

  return property.type === "Literal" && typeof property.value === "string" ? property.value : null;
};

/**
 * Forbids `toSorted`, `toReversed`, `toSpliced`, and `with` calls in code the iOS apps run. Their
 * JavaScript engine, Hermes, has none of them, while Node and the browsers do, so tests pass and
 * only a run on the phone fails. Oxlint's JavaScript plugins see no types, so a `with` call counts
 * on any receiver; the iOS code calls no other `with`.
 */
export const noChangeArrayByCopyRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Forbid the array methods Hermes lacks in code the iOS apps run",
    },
    messages: {
      missing:
        "Hermes, the iOS apps' JavaScript engine, has no array `{{name}}`, and Node tests pass without it. Change a copy instead, such as `const sorted = [...items]; sorted.sort(compare);`.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const name = calledName(node.callee);

        if (name !== null && COPYING_METHODS.has(name)) {
          context.report({ node: node.callee, messageId: "missing", data: { name } });
        }
      },
    };
  },
});
