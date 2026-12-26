import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";

import { photosWriterRule } from "./photos-writer.ts";

RuleTester.describe = describe;
RuleTester.it = it;

const photos = "/repo/packages/platform/convex/photos/example.ts";
const writer = "/repo/packages/platform/convex/photos/write.ts";
const core = "/repo/packages/platform/convex/core/example.ts";

const inPhotos = (code: string) => ({ code, filename: photos });
const inWriter = (code: string) => ({ code, filename: writer });
const inCore = (code: string) => ({ code, filename: core });

new RuleTester().run("photos-writer", photosWriterRule, {
  valid: [
    inWriter(`await ctx.db.insert("photos", fields);`),
    inPhotos(`const rows = await ctx.db.query("photoMonths").take(2);`),
    inPhotos(`await movePhotos(ctx, [{ before: photo, after }]);`),
  ],
  invalid: [
    { ...inPhotos(`await ctx.db.insert("photos", fields);`), errors: [{ messageId: "direct" }] },
    { ...inPhotos(`await ctx.db.patch(row._id, { count });`), errors: [{ messageId: "direct" }] },
    { ...inPhotos(`await db.replace(photo._id, after);`), errors: [{ messageId: "direct" }] },
    { ...inPhotos(`await ctx.db.delete(photo._id);`), errors: [{ messageId: "direct" }] },
    { ...inCore(`await ctx.db.insert("photoVaults", vault);`), errors: [{ messageId: "direct" }] },
    { ...inCore(`await ctx.db.table(name).patch(id, f);`), errors: [{ messageId: "hidden" }] },
  ],
});
