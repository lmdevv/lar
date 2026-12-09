import { readdirSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

import { defineRule } from "@oxlint/plugins";

const stemOf = (name: string): string => name.replace(/\.(?:ts|tsx)$/u, "");

const coreModules = new Set(
  readdirSync(fileURLToPath(new URL("../../../../packages/mobile-core/src", import.meta.url)))
    .filter((name) => /\.(?:ts|tsx)$/u.test(name) && !/\.test\.tsx?$/u.test(name))
    .map(stemOf),
);

const SHARED_EXPORTS: Readonly<Record<string, string>> = {
  signedInChoice: "@lar-media/mobile-core/invite-choice",
  sameServer: "@lar-media/mobile-core/server",
  displayHost: "@lar-media/mobile-core/server",
};

/** Forbid mobile apps from duplicating `@lar-media/mobile-core` modules or shared sign-in helpers. */
export const noDuplicateMobileCoreRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Forbid app-local copies of @lar-media/mobile-core modules and shared QR/device sign-in helpers.",
    },
    messages: {
      duplicateFile:
        "Duplicates @lar-media/mobile-core/{{name}}. Import from @lar-media/mobile-core/{{name}} instead.",
      duplicateExport:
        "App-local {{name}} duplicates {{target}}. Import {{name}} from {{target}} instead.",
      deviceSignInRefused:
        "Handle DeviceSignInRefused through useDeviceSignIn from @lar-media/mobile-core/sign-in-react instead.",
    },
  },
  create(context) {
    const file = context.filename.replaceAll("\\", "/");
    const isRoute = /\/apps\/mobile\/[^/]+\/src\/app\//u.test(file);
    const stem = stemOf(basename(file));

    return {
      Program(node) {
        if (!isRoute && coreModules.has(stem)) {
          context.report({ node, messageId: "duplicateFile", data: { name: stem } });
        }
      },
      Literal(node) {
        if (node.value === "DeviceSignInRefused") {
          context.report({ node, messageId: "deviceSignInRefused" });
        }
      },
      ExportNamedDeclaration(node) {
        const decl = node.declaration;

        if (decl === null || decl === undefined) return;

        const names =
          decl.type === "FunctionDeclaration" && decl.id !== null
            ? [decl.id.name]
            : decl.type === "VariableDeclaration"
              ? decl.declarations.flatMap((d) => (d.id.type === "Identifier" ? [d.id.name] : []))
              : [];

        for (const name of names) {
          const target = SHARED_EXPORTS[name];

          if (target !== undefined) {
            context.report({ node, messageId: "duplicateExport", data: { name, target } });
          }
        }
      },
    };
  },
});
