import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

import { nameOf } from "./single-writer.ts";

const SHARED_MODULE = "apps/media/src/http/public-address.ts";

const NET_MODULES: ReadonlySet<string> = new Set(["net", "node:net"]);

/** Keep the media service's one list of addresses it may dial in `apps/media/src/http/public-address.ts`. */
export const singleAddressPolicyRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: `Allow \`new BlockList()\` from node:net only in ${SHARED_MODULE}, so outbound address checks cannot drift apart.`,
    },
    messages: {
      duplicate: `Check addresses with \`isPublicAddress\` from ${SHARED_MODULE} instead of building another \`BlockList\`; copies drift apart and let blocked addresses through.`,
    },
  },
  create(context) {
    if (context.filename.replaceAll("\\", "/").endsWith(SHARED_MODULE)) return {};

    const classes = new Set<string>();
    const namespaces = new Set<string>();
    const constructions: Array<ESTree.NewExpression> = [];

    return {
      ImportDeclaration(node) {
        if (!NET_MODULES.has(node.source.value)) return;

        for (const specifier of node.specifiers) {
          if (specifier.type !== "ImportSpecifier") namespaces.add(specifier.local.name);
          else if (nameOf(specifier.imported, false) === "BlockList") classes.add(specifier.local.name);
        }
      },
      NewExpression(node) {
        constructions.push(node);
      },
      "Program:exit"() {
        for (const node of constructions) {
          const { callee } = node;

          const isBlockList =
            callee.type === "Identifier"
              ? classes.has(callee.name)
              : callee.type === "MemberExpression" &&
                !callee.computed &&
                callee.object.type === "Identifier" &&
                namespaces.has(callee.object.name) &&
                callee.property.type === "Identifier" &&
                callee.property.name === "BlockList";

          if (isBlockList) context.report({ node, messageId: "duplicate" });
        }
      },
    };
  },
});
