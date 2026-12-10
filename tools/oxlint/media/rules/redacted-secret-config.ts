import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

/** Config constructors that keep the value as plain text. */
const PLAIN_CONFIGS: ReadonlySet<string> = new Set(["String", "NonEmptyString"]);

/** A setting whose last word names a secret: `TMDB_API_KEY`, `LAR_TICKET_KEYS`, `ADMIN_TOKEN`. */
const SECRET_NAME = /(^|_)(KEYS?|TOKENS?|SECRETS?|PASSWORDS?)$/u;

const literalText = (node: ESTree.Node | undefined): string | null => {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;

  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? null;
  }

  return null;
};

/**
 * Requires `Config.Redacted` for a setting whose name ends in KEY, TOKEN, SECRET, or PASSWORD, so
 * the value prints as `<redacted>` in logs, errors, and spans instead of as itself.
 */
export const redactedSecretConfigRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Require Config.Redacted for settings named as secrets",
    },
    messages: {
      plain:
        "`{{key}}` names a secret: read it with Config.Redacted so logs and errors print `<redacted>` instead of the value.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const { callee } = node;

        if (
          callee.type !== "MemberExpression" ||
          callee.computed ||
          callee.object.type !== "Identifier" ||
          callee.object.name !== "Config" ||
          callee.property.type !== "Identifier" ||
          !PLAIN_CONFIGS.has(callee.property.name)
        ) {
          return;
        }

        const key = literalText(node.arguments[0]);

        if (key !== null && SECRET_NAME.test(key)) {
          context.report({ node, messageId: "plain", data: { key } });
        }
      },
    };
  },
});
