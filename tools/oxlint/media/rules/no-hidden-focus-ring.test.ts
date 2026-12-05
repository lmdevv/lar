import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";

import { noHiddenFocusRingRule } from "./no-hidden-focus-ring.ts";

RuleTester.describe = describe;
RuleTester.it = it;

const inWeb = (code: string) => ({
  code,
  filename: "/repo/apps/web/music/src/components/example.tsx",
});

new RuleTester().run("no-hidden-focus-ring", noHiddenFocusRingRule, {
  valid: [
    inWeb(`<button type="button" className="px-3 py-1">Play</button>`),
    inWeb(`<select className="h-9 rounded-control border border-hairline bg-surface" />`),
    inWeb(
      `<button type="button" className="outline-none focus-visible:ring-2 focus-visible:ring-ring/50">Play</button>`,
    ),
    inWeb(`<Link to="/" className="outline-none focus-visible:underline">Album</Link>`),
    inWeb(
      `<button type="button" className="outline-none focus-visible:bg-surface">Item</button>`,
    ),
    inWeb(
      `<button type="button" className="outline-none focus-visible:outline-2">Filter</button>`,
    ),
    inWeb(`
      const base = "rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/50";
      export function Play() { return <button type="button" className={cn(base, "size-10")} />; }
    `),
    inWeb(`
      const tile = "group/tile outline-none";
      const ring = "group-focus-visible/tile:ring-3 group-focus-visible/tile:ring-accent";
      export function Tile() {
        return <button type="button" className={tile}><span className={ring} /></button>;
      }
    `),
    // Non-tabbable overlay/dialog containers are allowed to omit a focus outline.
    inWeb(`<Dialog.Popup className="fixed inset-0 outline-none" />`),
    inWeb(`<div tabIndex={-1} className="outline-none" />`),
    // Text inputs inside styled wrappers rely on the parent container's focus-visible ring.
    inWeb(`<input className="bg-transparent outline-none" />`),
  ],
  invalid: [
    {
      ...inWeb(`<button type="button" className="focus-visible:outline-none">Play</button>`),
      errors: [{ messageId: "hiddenFocusVisible" }],
    },
    {
      ...inWeb(`<button type="button" className="focus-visible:ring-0">Play</button>`),
      errors: [{ messageId: "hiddenFocusVisible" }],
    },
    {
      ...inWeb(`<div className="lg:focus-visible:outline-0" />`),
      errors: [{ messageId: "hiddenFocusVisible" }],
    },
    {
      ...inWeb(`<select className="h-9 bg-surface outline-none" />`),
      errors: [{ messageId: "missingFocusReplacement" }],
    },
    {
      ...inWeb(`<button type="button" className="flex items-center outline-none">Play</button>`),
      errors: [{ messageId: "missingFocusReplacement" }],
    },
    {
      ...inWeb(`<Link to="/" className={cn("flex rounded-full outline-none", active && "bg-text/8")} />`),
      errors: [{ messageId: "missingFocusReplacement" }],
    },
    {
      ...inWeb(`<DialogClose className="flex justify-center outline-none" />`),
      errors: [{ messageId: "missingFocusReplacement" }],
    },
    // Revealing an element on focus-visible without drawing a ring/outline/bg/underline is not a focus ring.
    {
      ...inWeb(
        `<button type="button" className="outline-none opacity-0 focus-visible:opacity-100">Play</button>`,
      ),
      errors: [{ messageId: "missingFocusReplacement" }],
    },
    {
      ...inWeb(`<div role="button" tabIndex={0} className="outline-none">Press</div>`),
      errors: [{ messageId: "missingFocusReplacement" }],
    },
  ],
});
