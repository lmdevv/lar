import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

const root = import.meta.dirname;

/** The package's modules that clients ship: all but the tests and what only tests use. */
const shipped = readdirSync(root, { encoding: "utf8", recursive: true }).filter(
  (name) => /(?<!\.test)\.tsx?$/u.test(name) && !/^(?:testing|web-store)\//u.test(name),
);

const code = (name: string): string =>
  readFileSync(join(root, name), "utf8")
    .replaceAll(/\/\*[\s\S]*?\*\//gu, "")
    .replaceAll(/^\s*\/\/.*$/gmu, "");

const having = (pattern: RegExp): ReadonlyArray<string> =>
  shipped.filter((name) => pattern.test(code(name)));

/** Whether a shipped module may import `from`: another one of them, or a package for any client. */
const mayImport = (name: string, from: string): boolean =>
  from.startsWith(".")
    ? shipped.includes(`${join(dirname(name), from)}.ts`)
    : /^(?:effect|@lar-media\/contracts\/.+|@lar-media\/sdk\/.+)$/u.test(from);

/**
 * `tsconfig.json` has no DOM types, so most of a browser's globals do not typecheck in these
 * modules. Node's types are there for the tests, and declare Node's own globals and some that a
 * browser has too, so those are looked for here.
 */
describe("what clients ship of the photo rules", () => {
  it("imports only what runs in a browser and in Hermes alike", () => {
    const imports = shipped.flatMap((name) =>
      [...code(name).matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/gu)].map(([, from = ""]) => ({
        name,
        from,
      })),
    );

    expect(imports.length).toBeGreaterThan(0);
    expect(imports.filter(({ name, from }) => !mayImport(name, from))).toEqual([]);
    // The SDK's entry points hold a client each, of which these need the types alone.
    expect(having(/^import (?!type)[^;]*"@lar-media\/sdk/mu)).toEqual([]);
  });

  it("uses no global that only Node or a browser has", () => {
    expect(having(/\b(?:Buffer|process|global|require|setImmediate)\b/u)).toEqual([]);
    expect(
      having(
        /\b(?:window|document|localStorage|sessionStorage|navigator|WebSocket|structuredClone)\b/u,
      ),
    ).toEqual([]);
  });

  it("uses nothing Hermes lacks", () => {
    expect(having(/\.toSorted\(/u)).toEqual([]);
    // Of `Intl`, Hermes has these three alone.
    expect(having(/\bIntl\.(?!(?:DateTimeFormat|NumberFormat|Collator)\b)/u)).toEqual([]);
  });
});
