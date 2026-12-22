import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

/** iOS presentations that stop below the status bar. Every other one covers the whole screen. */
const SHEETS: ReadonlySet<string> = new Set(["pageSheet", "formSheet"]);

const stringValue = (value: ESTree.JSXAttribute["value"]): string | null => {
  const literal = value?.type === "JSXExpressionContainer" ? value.expression : value;

  return literal?.type === "Literal" && typeof literal.value === "string" ? literal.value : null;
};

const tagName = (element: ESTree.JSXElement): string | null =>
  element.openingElement.name.type === "JSXIdentifier" ? element.openingElement.name.name : null;

/**
 * Requires a full-screen `Modal` from `react-native` to wrap its content in one
 * `SafeAreaProvider`, so the content measures the modal's own safe-area insets.
 */
export const noBareModalRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require full-screen react-native Modals to wrap their content in SafeAreaProvider.",
    },
    messages: {
      bare: "A full-screen `<Modal>` draws under the status bar, and safe-area insets measured outside it do not apply inside it. Make `<SafeAreaProvider>` from react-native-safe-area-context its only child, or set `presentationStyle` to `pageSheet` or `formSheet`.",
    },
  },
  create(context) {
    const modals = new Set<string>();
    const providers = new Set<string>();

    return {
      ImportDeclaration(node) {
        const source = node.source.value;

        for (const specifier of node.specifiers) {
          if (specifier.type !== "ImportSpecifier" || specifier.imported.type !== "Identifier") {
            continue;
          }

          const imported = specifier.imported.name;

          if (source === "react-native" && imported === "Modal") {
            modals.add(specifier.local.name);
          } else if (
            source === "react-native-safe-area-context" &&
            imported === "SafeAreaProvider"
          ) {
            providers.add(specifier.local.name);
          }
        }
      },
      JSXElement(node) {
        const name = tagName(node);

        if (name === null || !modals.has(name)) return;

        for (const attribute of node.openingElement.attributes) {
          if (
            attribute.type === "JSXAttribute" &&
            attribute.name.type === "JSXIdentifier" &&
            attribute.name.name === "presentationStyle"
          ) {
            const style = stringValue(attribute.value);

            if (style !== null && SHEETS.has(style)) return;
          }
        }

        const children = node.children.filter(
          (child) => child.type !== "JSXText" || child.value.trim() !== "",
        );
        const [only] = children;

        if (children.length === 1 && only?.type === "JSXElement") {
          const child = tagName(only);

          if (child !== null && providers.has(child)) return;
        }

        context.report({ node: node.openingElement, messageId: "bare" });
      },
    };
  },
});
