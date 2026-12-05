import type { CreateOnceRule, Span } from "@oxlint/plugins";

const INTERACTIVE_TAGS = new Set(["a", "button", "select", "summary", "textarea"]);

const INTERACTIVE_COMPONENTS = new Set([
  "AccordionTrigger",
  "Button",
  "DialogClose",
  "DialogTrigger",
  "DropdownMenuTrigger",
  "Link",
  "MenuTrigger",
  "PopoverTrigger",
  "SheetClose",
  "SheetTrigger",
  "SliderThumb",
  "TabsTrigger",
]);

const INTERACTIVE_MEMBER_PROPS = new Set(["Close", "Tab", "Thumb", "Trigger"]);

const INTERACTIVE_ROLES = new Set([
  "button",
  "checkbox",
  "combobox",
  "link",
  "listbox",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "slider",
  "switch",
  "tab",
]);

const OUTLINE_REMOVERS = new Set([
  "outline-none",
  "outline-0",
  "outline-hidden",
  "focus:outline-none",
  "focus:outline-0",
  "focus:outline-hidden",
]);

/** Matches explicit suppression of the `:focus-visible` indicator, with any leading variant prefixes. */
const HIDDEN_FOCUS_VISIBLE =
  /(?:^|:)focus-visible:(?:outline-none|outline-0|outline-hidden|ring-0|ring-none)$/;

/** Visibility/pointer utilities under `focus-visible:` reveal a control but do not draw a focus ring. */
const NON_INDICATOR_FOCUS_VISIBLE =
  /(?:^|:)focus-visible:(?:opacity-|pointer-events-|visible|invisible|block|flex|inline|outline-none$|outline-0$|outline-hidden$|ring-0$|ring-none$)/;

const VISIBLE_FOCUS_STYLE =
  /(?:^|:)(?:focus-visible:(?!opacity-|pointer-events-|visible$|invisible$|block$|flex$|inline$|outline-none$|outline-0$|outline-hidden$|ring-0$|ring-none$).+|focus:(?:ring-(?!0$|none$)|outline-(?!none$|0$|hidden$)|border-|bg-)|data-highlighted:.+)/;

const GROUP_NAME = /^group\/([A-Za-z0-9_-]+)$/;

interface AstNode {
  readonly type: string;
  readonly [key: string]: unknown;
}

const isNode = (value: unknown): value is AstNode =>
  typeof value === "object" && value !== null && "type" in value;

const isStringLiteral = (node: unknown): node is AstNode & { readonly value: string } =>
  isNode(node) && node.type === "Literal" && typeof node.value === "string";

const jsxTagName = (
  name: unknown,
): { readonly simple: string | null; readonly member: string | null } => {
  if (!isNode(name)) return { simple: null, member: null };
  if (name.type === "JSXIdentifier" && typeof name.name === "string") {
    return { simple: name.name, member: null };
  }
  if (
    name.type === "JSXMemberExpression" &&
    isNode(name.property) &&
    name.property.type === "JSXIdentifier" &&
    typeof name.property.name === "string"
  ) {
    return { simple: null, member: name.property.name };
  }
  return { simple: null, member: null };
};

const readStaticAttrString = (attr: AstNode): string | null => {
  const { value } = attr;
  if (isStringLiteral(value)) return value.value;
  if (isNode(value) && value.type === "JSXExpressionContainer" && isStringLiteral(value.expression)) {
    return value.expression.value;
  }
  return null;
};

const readStaticAttrNumber = (attr: AstNode): number | null => {
  const { value } = attr;
  if (!isNode(value) || value.type !== "JSXExpressionContainer") return null;
  const { expression } = value;
  if (isNode(expression) && expression.type === "Literal" && typeof expression.value === "number") {
    return expression.value;
  }
  return null;
};

const isInteractiveElement = (opening: AstNode): boolean => {
  const { simple, member } = jsxTagName(opening.name);
  // Text inputs inside styled field wrappers rely on their container's focus style or caret;
  // explicit `focus-visible:outline-none` on inputs is still caught by the token check.
  if (simple === "input") return false;
  if (simple !== null && (INTERACTIVE_TAGS.has(simple) || INTERACTIVE_COMPONENTS.has(simple))) {
    return true;
  }
  if (member !== null && INTERACTIVE_MEMBER_PROPS.has(member)) return true;

  if (!Array.isArray(opening.attributes)) return false;

  for (const attr of opening.attributes) {
    if (!isNode(attr) || attr.type !== "JSXAttribute" || !isNode(attr.name)) continue;
    const attrName = attr.name.type === "JSXIdentifier" ? attr.name.name : null;
    if (attrName === "role") {
      const role = readStaticAttrString(attr);
      if (role !== null && INTERACTIVE_ROLES.has(role)) return true;
    }
    if (attrName === "tabIndex") {
      const tabIndex = readStaticAttrNumber(attr);
      if (tabIndex !== null && tabIndex >= 0) return true;
    }
  }

  return false;
};

const splitTokens = (raw: string): ReadonlyArray<string> =>
  raw.trim().length === 0 ? [] : raw.trim().split(/\s+/);

const collectStrings = (
  node: unknown,
  bindings: ReadonlyMap<string, AstNode>,
  seen: Set<string>,
  out: Array<string>,
): void => {
  if (!isNode(node)) return;

  switch (node.type) {
    case "Literal":
      if (typeof node.value === "string") out.push(node.value);
      return;
    case "TemplateLiteral":
      if (Array.isArray(node.quasis)) {
        for (const quasi of node.quasis) {
          if (
            isNode(quasi) &&
            isNode(quasi.value) &&
            typeof quasi.value.cooked === "string"
          ) {
            out.push(quasi.value.cooked);
          }
        }
      }
      if (Array.isArray(node.expressions)) {
        for (const expr of node.expressions) collectStrings(expr, bindings, seen, out);
      }
      return;
    case "JSXExpressionContainer":
      collectStrings(node.expression, bindings, seen, out);
      return;
    case "Identifier":
      if (typeof node.name === "string" && !seen.has(node.name)) {
        const init = bindings.get(node.name);
        if (init !== undefined) {
          seen.add(node.name);
          collectStrings(init, bindings, seen, out);
        }
      }
      return;
    case "CallExpression":
      collectStrings(node.callee, bindings, seen, out);
      if (Array.isArray(node.arguments)) {
        for (const arg of node.arguments) collectStrings(arg, bindings, seen, out);
      }
      return;
    case "ConditionalExpression":
      collectStrings(node.consequent, bindings, seen, out);
      collectStrings(node.alternate, bindings, seen, out);
      return;
    case "LogicalExpression":
      collectStrings(node.left, bindings, seen, out);
      collectStrings(node.right, bindings, seen, out);
      return;
    case "ArrayExpression":
      if (Array.isArray(node.elements)) {
        for (const el of node.elements) collectStrings(el, bindings, seen, out);
      }
      return;
    case "ObjectExpression":
      if (Array.isArray(node.properties)) {
        for (const prop of node.properties) {
          if (!isNode(prop)) continue;
          if (prop.type === "Property") {
            collectStrings(prop.key, bindings, seen, out);
            collectStrings(prop.value, bindings, seen, out);
          } else if (prop.type === "SpreadElement") {
            collectStrings(prop.argument, bindings, seen, out);
          }
        }
      }
      return;
    case "MemberExpression":
      collectStrings(node.object, bindings, seen, out);
      return;
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
    case "ParenthesizedExpression":
      collectStrings(node.expression, bindings, seen, out);
      return;
    default:
      return;
  }
};

const collectGroupFocusVisibleNames = (sourceText: string): ReadonlySet<string> => {
  const names = new Set<string>();
  const re = /group-focus-visible\/([A-Za-z0-9_-]+):/g;
  for (const match of sourceText.matchAll(re)) {
    if (match[1] !== undefined) names.add(match[1]);
  }
  return names;
};

/**
 * Enforces AGENTS.md's "Focus rings stay" policy across DOM UI code:
 *
 * 1. Never hide the `:focus-visible` indicator (e.g. `focus-visible:outline-none`,
 *    `focus-visible:ring-0`).
 * 2. Never strip the focus outline (`outline-none` / `outline-0`) on an interactive control
 *    without replacing it with a visible `:focus-visible` style (or a `group-focus-visible/<name>`
 *    indicator on a child).
 */
export const noHiddenFocusRingRule: CreateOnceRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Forbid hiding :focus-visible focus rings or stripping focus outlines on interactive controls without a visible replacement",
    },
    messages: {
      hiddenFocusVisible:
        "Never hide the keyboard focus ring with `{{token}}`. Keep the default `:focus-visible` outline or replace it with a visible `focus-visible:ring-*` style.",
      missingFocusReplacement:
        "Interactive control removes its focus outline (`{{token}}`) without a visible `:focus-visible` replacement. Remove `{{token}}` to keep the default focus ring, or add a visible indicator such as `focus-visible:ring-2 focus-visible:ring-ring/50`.",
    },
  },
  createOnce(context) {
    let bindings = new Map<string, AstNode>();
    let groupFocusVisibleNames: ReadonlySet<string> = new Set();
    let pendingElements: Array<{ readonly opening: AstNode; readonly classAttr: AstNode }> = [];

    return {
      before() {
        bindings = new Map();
        groupFocusVisibleNames = collectGroupFocusVisibleNames(context.sourceCode.text);
        pendingElements = [];
      },

      VariableDeclarator(node) {
        if (
          isNode(node.id) &&
          node.id.type === "Identifier" &&
          typeof node.id.name === "string" &&
          isNode(node.init)
        ) {
          bindings.set(node.id.name, node.init);
        }
      },

      Literal(node) {
        if (typeof node.value !== "string") return;
        for (const token of splitTokens(node.value)) {
          if (HIDDEN_FOCUS_VISIBLE.test(token)) {
            context.report({
              node: node as Span,
              messageId: "hiddenFocusVisible",
              data: { token },
            });
          }
        }
      },

      TemplateElement(node) {
        const raw = node.value.cooked;
        if (typeof raw !== "string") return;
        for (const token of splitTokens(raw)) {
          if (HIDDEN_FOCUS_VISIBLE.test(token)) {
            context.report({
              node: node as Span,
              messageId: "hiddenFocusVisible",
              data: { token },
            });
          }
        }
      },

      JSXOpeningElement(node) {
        const opening = node as unknown as AstNode;
        if (!isInteractiveElement(opening) || !Array.isArray(opening.attributes)) return;

        for (const attr of opening.attributes) {
          if (
            isNode(attr) &&
            attr.type === "JSXAttribute" &&
            isNode(attr.name) &&
            attr.name.type === "JSXIdentifier" &&
            attr.name.name === "className"
          ) {
            pendingElements.push({ opening, classAttr: attr });
          }
        }
      },

      "Program:exit"() {
        for (const { classAttr } of pendingElements) {
          const strings: Array<string> = [];
          collectStrings(classAttr.value, bindings, new Set(), strings);
          const tokens = strings.flatMap(splitTokens);

          const remover = tokens.find((token) => OUTLINE_REMOVERS.has(token));
          if (remover === undefined) continue;

          const hasVisibleFocus = tokens.some(
            (token) =>
              VISIBLE_FOCUS_STYLE.test(token) && !NON_INDICATOR_FOCUS_VISIBLE.test(token),
          );
          if (hasVisibleFocus) continue;

          const hasGroupFocus = tokens.some((token) => {
            const match = GROUP_NAME.exec(token);
            return match?.[1] !== undefined && groupFocusVisibleNames.has(match[1]);
          });
          if (hasGroupFocus) continue;

          context.report({
            node: classAttr as unknown as Span,
            messageId: "missingFocusReplacement",
            data: { token: remover },
          });
        }
      },
    };
  },
};
