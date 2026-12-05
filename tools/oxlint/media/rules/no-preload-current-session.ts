import type { CreateOnceRule, Span } from "@oxlint/plugins";

interface AstNode {
  readonly type: string;
  readonly [key: string]: unknown;
}

const isNode = (value: unknown): value is AstNode =>
  typeof value === "object" && value !== null && "type" in value;

const unwrap = (node: unknown): AstNode | null => {
  if (!isNode(node)) return null;
  if (
    node.type === "ChainExpression" ||
    node.type === "TSNonNullExpression" ||
    node.type === "TSAsExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "ParenthesizedExpression"
  ) {
    return unwrap(node.expression);
  }
  return node;
};

const memberPropertyName = (node: AstNode): string | null => {
  if (node.type !== "MemberExpression") return null;
  const { property, computed } = node;
  if (!isNode(property)) return null;
  if (computed !== true && property.type === "Identifier" && typeof property.name === "string") {
    return property.name;
  }
  if (computed === true && property.type === "Literal" && typeof property.value === "string") {
    return property.value;
  }
  return null;
};

const isSessionsExpr = (node: unknown, sessionsBindings: ReadonlySet<string>): boolean => {
  const cur = unwrap(node);
  if (cur === null) return false;
  if (cur.type === "Identifier" && typeof cur.name === "string") {
    return sessionsBindings.has(cur.name);
  }
  return memberPropertyName(cur) === "sessions";
};

const isCurrentSessionExpr = (
  node: unknown,
  sessionsBindings: ReadonlySet<string>,
  currentBindings: ReadonlySet<string>,
): boolean => {
  const cur = unwrap(node);
  if (cur === null) return false;
  if (cur.type === "Identifier" && typeof cur.name === "string") {
    return currentBindings.has(cur.name);
  }
  if (memberPropertyName(cur) === "current") {
    return isSessionsExpr(cur.object, sessionsBindings);
  }
  return false;
};

/**
 * Enforces AGENTS.md's rule that web route loaders never preload `core.auth.sessions.current`:
 * the signed-in shell owns that query and its failure screen.
 */
export const noPreloadCurrentSessionRule: CreateOnceRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Forbid preloading core.auth.sessions.current in web apps",
    },
    messages: {
      noPreload:
        "Never preload `core.auth.sessions.current`; the signed-in shell owns that query and its failure screen (AGENTS.md). In a route loader, read `platform.core.auth.sessions.current.watch().getSnapshot()` instead.",
    },
  },
  createOnce(context) {
    let sessionsBindings = new Set<string>();
    let currentBindings = new Set<string>();
    let preloadBindings = new Set<string>();

    return {
      before() {
        sessionsBindings = new Set();
        currentBindings = new Set();
        preloadBindings = new Set();
      },

      VariableDeclarator(node) {
        const init = unwrap(node.init);
        if (init === null) return;

        if (isNode(node.id) && node.id.type === "Identifier" && typeof node.id.name === "string") {
          if (isCurrentSessionExpr(init, sessionsBindings, currentBindings)) {
            currentBindings.add(node.id.name);
          } else if (isSessionsExpr(init, sessionsBindings)) {
            sessionsBindings.add(node.id.name);
          } else if (
            memberPropertyName(init) === "preload" &&
            isCurrentSessionExpr(init.object, sessionsBindings, currentBindings)
          ) {
            preloadBindings.add(node.id.name);
          }
          return;
        }

        if (isNode(node.id) && node.id.type === "ObjectPattern" && Array.isArray(node.id.properties)) {
          const fromSessions = isSessionsExpr(init, sessionsBindings);
          const fromCurrent = isCurrentSessionExpr(init, sessionsBindings, currentBindings);

          for (const prop of node.id.properties) {
            if (!isNode(prop) || prop.type !== "Property") continue;
            const key =
              isNode(prop.key) && prop.key.type === "Identifier" && typeof prop.key.name === "string"
                ? prop.key.name
                : null;
            const local =
              isNode(prop.value) &&
              prop.value.type === "Identifier" &&
              typeof prop.value.name === "string"
                ? prop.value.name
                : null;
            if (key === null || local === null) continue;
            if (fromSessions && key === "current") currentBindings.add(local);
            if (fromCurrent && key === "preload") preloadBindings.add(local);
          }
        }
      },

      CallExpression(node) {
        const callee = unwrap(node.callee);
        if (callee === null) return;

        if (
          callee.type === "Identifier" &&
          typeof callee.name === "string" &&
          preloadBindings.has(callee.name)
        ) {
          context.report({ node: node as Span, messageId: "noPreload" });
          return;
        }

        if (
          memberPropertyName(callee) === "preload" &&
          isCurrentSessionExpr(callee.object, sessionsBindings, currentBindings)
        ) {
          context.report({ node: node as Span, messageId: "noPreload" });
        }
      },
    };
  },
};
