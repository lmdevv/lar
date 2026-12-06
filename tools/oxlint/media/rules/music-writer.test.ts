import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";

import { musicWriterRule } from "./music-writer.ts";

RuleTester.describe = describe;
RuleTester.it = it;

const music = "/repo/packages/platform/convex/music/example.ts";
const core = "/repo/packages/platform/convex/core/example.ts";
const catalog = "/repo/packages/platform/convex/music/catalog.ts";

const inMusic = (code: string) => ({ code, filename: music });
const inCore = (code: string) => ({ code, filename: core });
const inCatalog = (code: string) => ({ code, filename: catalog });

new RuleTester().run("music-writer", musicWriterRule, {
  valid: [
    inCatalog(`const found = await store.first("albums", (q) => q.withIndex("by_artist"));`),
    inCatalog(`import type { PaginationOptions } from "convex/server";`),
  ],
  invalid: [
    { ...inMusic(`await ctx.db.insert("tracks", fields);`), errors: [{ messageId: "direct" }] },
    { ...inMusic(`await ctx.db.patch(album._id, patch);`), errors: [{ messageId: "direct" }] },
    { ...inMusic(`await ctx.db.delete(album._id);`), errors: [{ messageId: "direct" }] },
    { ...inMusic(`await db.replace(id, doc);`), errors: [{ messageId: "direct" }] },
    { ...inCore(`await ctx.db.insert("albums", album);`), errors: [{ messageId: "direct" }] },
    { ...inCore(`await ctx.db.table(name).patch(id, f);`), errors: [{ messageId: "hidden" }] },
    {
      ...inCatalog(`const rows = await ctx.db.query("tracks").take(2);`),
      errors: [{ messageId: "store" }],
    },
    {
      ...inCatalog(`const read = (db) => db.get(id);`),
      errors: [{ messageId: "store" }, { messageId: "store" }],
    },
    {
      ...inCatalog(`import type { GenericDatabaseWriter } from "convex/server";`),
      errors: [{ messageId: "store" }],
    },
    {
      ...inCatalog(`import type { MutationCtx } from "../_generated/server";`),
      errors: [{ messageId: "store" }],
    },
  ],
});
