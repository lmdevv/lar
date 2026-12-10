import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";

import { overlayFocusReturnRule } from "./overlay-focus-return.ts";

RuleTester.describe = describe;
RuleTester.it = it;

const inWeb = (code: string) => ({
  code,
  filename: "/repo/apps/web/movies/src/components/player/cast-menu.tsx",
});

const focusReturn = `import { useKeyboardFocusReturn } from "@lar-media/ui/lib/focus-policy";`;

new RuleTester().run("overlay-focus-return", overlayFocusReturnRule, {
  valid: [
    inWeb(`import { Popover } from "@base-ui/react/popover";\n${focusReturn}`),
    inWeb(`${focusReturn}\nimport { Menu as MenuPrimitive } from "@base-ui/react/menu";`),
    inWeb(
      `import { Dialog } from "@base-ui/react/dialog";\nimport { keepsShortcutsProps, useKeyboardFocusReturn } from "../lib/focus-policy";`,
    ),
    inWeb(`import { Dialog } from "@lar-media/ui/components/dialog";`),
    inWeb(`import { Slider } from "@base-ui/react/slider";`),
    inWeb(`import { Tooltip } from "@base-ui/react";`),
  ],
  invalid: [
    {
      ...inWeb(`import { Popover } from "@base-ui/react/popover";`),
      errors: [{ messageId: "missing", data: { source: "@base-ui/react/popover" } }],
    },
    {
      ...inWeb(
        `import { AlertDialog } from "@base-ui/react/alert-dialog";\nimport { Menu } from "@base-ui/react/menu";`,
      ),
      errors: [{ messageId: "missing" }, { messageId: "missing" }],
    },
    {
      ...inWeb(`import { Dialog, Tooltip } from "@base-ui/react";`),
      errors: [{ messageId: "missing", data: { source: "@base-ui/react" } }],
    },
    {
      ...inWeb(
        `import { Dialog } from "@base-ui/react/dialog";\nimport { useKeyboardFocusReturn } from "./focus";`,
      ),
      errors: [{ messageId: "missing" }],
    },
  ],
});
