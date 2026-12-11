import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

/** Base UI's overlays, which take focus when they open and hand it back when they close. */
const OVERLAYS: ReadonlyMap<string, string> = new Map([
  ["AlertDialog", "@base-ui/react/alert-dialog"],
  ["Dialog", "@base-ui/react/dialog"],
  ["Menu", "@base-ui/react/menu"],
  ["Popover", "@base-ui/react/popover"],
]);

const OVERLAY_MODULES: ReadonlySet<string> = new Set(OVERLAYS.values());

const importedName = (specifier: ESTree.ImportDeclarationSpecifier): string | null => {
  if (specifier.type !== "ImportSpecifier") return null;

  return specifier.imported.type === "Identifier"
    ? specifier.imported.name
    : specifier.imported.value;
};

const opensOverlay = (node: ESTree.ImportDeclaration): boolean =>
  OVERLAY_MODULES.has(node.source.value) ||
  (node.source.value === "@base-ui/react" &&
    node.specifiers.some((specifier) => OVERLAYS.has(importedName(specifier) ?? "")));

const returnsFocus = (node: ESTree.ImportDeclaration): boolean =>
  /(^|\/)focus-policy$/u.test(node.source.value) &&
  node.specifiers.some((specifier) => importedName(specifier) === "useKeyboardFocusReturn");

/**
 * Requires a module that builds on a Base UI dialog, alert dialog, menu, or popover to import
 * `useKeyboardFocusReturn`, so focus goes back to the opener only after a keyboard open
 * (packages/ui/src/lib/focus-policy.ts). The shared wrappers in @lar-media/ui already do.
 */
export const overlayFocusReturnRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require useKeyboardFocusReturn in a module that builds on a Base UI overlay, or the shared wrapper instead",
    },
    messages: {
      missing:
        "`{{source}}` opens an overlay. Build it on the shared wrapper in @lar-media/ui/components, or pass `useKeyboardFocusReturn` from @lar-media/ui/lib/focus-policy as its `finalFocus`, so focus returns to the opener only after a keyboard open.",
    },
  },
  create(context) {
    const overlays: Array<ESTree.ImportDeclaration> = [];
    let focusReturned = false;

    return {
      ImportDeclaration(node) {
        if (opensOverlay(node)) overlays.push(node);

        if (returnsFocus(node)) focusReturned = true;
      },
      "Program:exit"() {
        if (focusReturned) return;

        for (const node of overlays) {
          context.report({ node, messageId: "missing", data: { source: node.source.value } });
        }
      },
    };
  },
});
