import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

const NODE_FS_MODULES: ReadonlySet<string> = new Set([
  "fs",
  "node:fs",
  "fs/promises",
  "node:fs/promises",
]);

/** Privileged or `fchown`-calling fs operations denied by the NixOS sandbox (`~@privileged`). */
const PRIVILEGED_FS_METHODS: ReadonlySet<string> = new Set([
  "copyFile",
  "copyFileSync",
  "cpSync",
  "chown",
  "chownSync",
  "fchown",
  "fchownSync",
  "lchown",
  "lchownSync",
]);

const NODE_FS_BANNED_IMPORTS: ReadonlySet<string> = new Set([...PRIVILEGED_FS_METHODS, "cp"]);

const nameOf = (key: ESTree.Node, computed: boolean): string | null => {
  if (!computed && key.type === "Identifier") return key.name;

  return key.type === "Literal" && typeof key.value === "string" ? key.value : null;
};

const unwrapped = (node: ESTree.Node): ESTree.Node =>
  node.type === "TSNonNullExpression" ||
  node.type === "TSAsExpression" ||
  node.type === "ParenthesizedExpression"
    ? unwrapped(node.expression)
    : node;

/** Whether `node` is `FileSystem.FileSystem` or `FileSystem`. */
const isFileSystemTag = (candidate: ESTree.Node): boolean => {
  const node = unwrapped(candidate);

  if (node.type === "Identifier") return node.name === "FileSystem";

  if (node.type !== "MemberExpression") return false;

  const object = unwrapped(node.object);

  return (
    object.type === "Identifier" &&
    object.name === "FileSystem" &&
    nameOf(node.property, node.computed) === "FileSystem"
  );
};

const isYieldedFileSystem = (candidate: ESTree.Node): boolean => {
  const node = unwrapped(candidate);

  return node.type === "YieldExpression" && node.argument !== null && isFileSystemTag(node.argument);
};

const hasFileSystemType = (param: ESTree.Node): boolean => {
  if (param.type !== "Identifier" || param.typeAnnotation == null) return false;

  const annotation = param.typeAnnotation.typeAnnotation;

  if (annotation.type !== "TSTypeReference") return false;

  const name = annotation.typeName;

  if (name.type === "Identifier") return name.name === "FileSystem";

  return (
    name.type === "TSQualifiedName" &&
    name.left.type === "Identifier" &&
    name.left.name === "FileSystem" &&
    name.right.name === "FileSystem"
  );
};

const isCopyMethod = (name: string): boolean =>
  name === "copyFile" || name === "copyFileSync" || name === "copy" || name === "cp" || name === "cpSync";

/**
 * Refuse filesystem calls that invoke `fchown`/`chown` (`copyFile`, `cp`, `FileSystem.copy`,
 * `chown`, `fchown`, `lchown`) inside the media service, whose NixOS sandbox denies `~@privileged`.
 */
export const noPrivilegedFsRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow filesystem APIs that call fchown/chown, which the NixOS module's SystemCallFilter (~@privileged) denies.",
    },
    messages: {
      copy: "`{{name}}` calls `fchown` through libuv, which the NixOS module's SystemCallFilter (~@privileged) denies. Copy bytes with `readFile` and `writeFile` (or `copyBytes` / `copyTree` from `testing/byte-copies.ts` in tests).",
      chown:
        "`{{name}}` calls a privileged ownership syscall denied by the NixOS module's SystemCallFilter (~@privileged).",
    },
  },
  create(context) {
    const nodeFsBindings = new Set<string>();
    const effectFsBindings = new Set<string>();
    const members: Array<ESTree.MemberExpression> = [];
    const patterns: Array<{
      readonly pattern: ESTree.ObjectPattern;
      readonly from: ESTree.Node;
    }> = [];

    const report = (node: ESTree.Node, name: string): void => {
      context.report({
        node,
        messageId: isCopyMethod(name) ? "copy" : "chown",
        data: { name },
      });
    };

    const isNodeFs = (candidate: ESTree.Node): boolean => {
      const node = unwrapped(candidate);

      if (node.type === "Identifier") return nodeFsBindings.has(node.name);

      return (
        node.type === "MemberExpression" &&
        nameOf(node.property, node.computed) === "promises" &&
        isNodeFs(node.object)
      );
    };

    const isEffectFs = (candidate: ESTree.Node): boolean => {
      const node = unwrapped(candidate);

      if (node.type === "Identifier") return effectFsBindings.has(node.name);

      return isYieldedFileSystem(node);
    };

    const recordParams = (params: ReadonlyArray<ESTree.Node>): void => {
      for (const param of params) {
        if (param.type === "Identifier" && hasFileSystemType(param)) {
          effectFsBindings.add(param.name);
        }
      }
    };

    return {
      ImportDeclaration(node) {
        if (!NODE_FS_MODULES.has(node.source.value)) return;

        for (const specifier of node.specifiers) {
          if (
            specifier.type === "ImportNamespaceSpecifier" ||
            specifier.type === "ImportDefaultSpecifier"
          ) {
            nodeFsBindings.add(specifier.local.name);
            continue;
          }

          if (specifier.type !== "ImportSpecifier") continue;

          const imported = nameOf(specifier.imported, false);

          if (imported !== null && NODE_FS_BANNED_IMPORTS.has(imported)) {
            report(specifier, imported);
          }
        }
      },
      VariableDeclarator(node) {
        if (node.init === null) return;

        if (node.id.type === "Identifier") {
          if (isNodeFs(node.init)) nodeFsBindings.add(node.id.name);

          if (isEffectFs(node.init)) effectFsBindings.add(node.id.name);
        } else if (node.id.type === "ObjectPattern") {
          patterns.push({ pattern: node.id, from: node.init });
        }
      },
      CallExpression(node) {
        // Track `FileSystem.FileSystem.use((fs) => ...)` and `Effect.map(FileSystem.FileSystem, (fs) => ...)`.
        if (
          node.callee.type === "MemberExpression" &&
          nameOf(node.callee.property, node.callee.computed) === "use" &&
          isFileSystemTag(node.callee.object)
        ) {
          const [callback] = node.arguments;

          if (
            callback !== undefined &&
            (callback.type === "ArrowFunctionExpression" || callback.type === "FunctionExpression")
          ) {
            const [first] = callback.params;

            if (first?.type === "Identifier") effectFsBindings.add(first.name);
          }
        }
      },
      FunctionDeclaration(node) {
        recordParams(node.params);
      },
      FunctionExpression(node) {
        recordParams(node.params);
      },
      ArrowFunctionExpression(node) {
        recordParams(node.params);
      },
      MemberExpression(node) {
        members.push(node);
      },
      "Program:exit"() {
        for (const { pattern, from } of patterns) {
          const fromNodeFs = isNodeFs(from);
          const fromEffectFs = isEffectFs(from);

          if (!fromNodeFs && !fromEffectFs) continue;

          for (const property of pattern.properties) {
            if (property.type !== "Property") continue;

            const name = nameOf(property.key, property.computed);

            if (name === null) continue;

            if (
              PRIVILEGED_FS_METHODS.has(name) ||
              (fromNodeFs && name === "cp") ||
              (fromEffectFs && name === "copy")
            ) {
              report(property, name);
            }
          }
        }

        for (const member of members) {
          const name = nameOf(member.property, member.computed);

          if (name === null) continue;

          if (PRIVILEGED_FS_METHODS.has(name)) {
            report(member, name);
          } else if (name === "cp" && isNodeFs(member.object)) {
            report(member, name);
          } else if (name === "copy" && isEffectFs(member.object)) {
            report(member, name);
          }
        }
      },
    };
  },
});
