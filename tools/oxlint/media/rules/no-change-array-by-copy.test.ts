import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";

import { noChangeArrayByCopyRule } from "./no-change-array-by-copy.ts";

RuleTester.describe = describe;
RuleTester.it = it;

const inApp = (code: string) => ({
  code,
  filename: "/repo/apps/mobile/music/src/lib/playlist-order.ts",
});

new RuleTester().run("no-change-array-by-copy", noChangeArrayByCopyRule, {
  valid: [
    inApp(`const sorted = [...items]; sorted.sort(compare);`),
    inApp(`const reversed = [...items]; reversed.reverse();`),
    inApp(`const rest = [...items]; rest.splice(at, 1);`),
    inApp(`const options = { with: 1 }; const value = options.with;`),
    inApp(`const sorted = sortedBy(items, compare);`),
  ],
  invalid: [
    {
      ...inApp(`const sorted = items.toSorted(compare);`),
      errors: [{ messageId: "missing", data: { name: "toSorted" } }],
    },
    {
      ...inApp(`for (const route of stack.toReversed()) visit(route);`),
      errors: [{ messageId: "missing", data: { name: "toReversed" } }],
    },
    {
      ...inApp(`const rest = list?.toSpliced(from, 1);`),
      errors: [{ messageId: "missing", data: { name: "toSpliced" } }],
    },
    {
      ...inApp(`const next = entries.with(at, entry);`),
      errors: [{ messageId: "missing", data: { name: "with" } }],
    },
    {
      ...inApp(`const sorted = items["toSorted"]();`),
      errors: [{ messageId: "missing", data: { name: "toSorted" } }],
    },
  ],
});
