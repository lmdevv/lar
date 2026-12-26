import { PHOTOS_TABLE_NAMES } from "../../../../packages/platform/convex/photos/tables.ts";
import { singleWriterRule } from "./single-writer.ts";

/**
 * Route every insert, patch, replace, and delete of a photos table through `photos/write.ts`, whose
 * `movePhotos` changes a photo, its month's count, and its vault's bytes in one transaction
 * (`single-writer.ts`).
 */
export const photosWriterRule = singleWriterRule({
  dir: "packages/platform/convex/photos/",
  writer: "packages/platform/convex/photos/write.ts",
  tables: new Set(PHOTOS_TABLE_NAMES),
  coreInserts: new Set(["libraries", "grants"]),
  writes: new Set(["insert", "patch", "replace", "delete"]),
  description: "Require photos-table writes to go through packages/platform/convex/photos/write.ts.",
  messages: {
    direct:
      "Write photos tables through packages/platform/convex/photos/write.ts, which keeps each month's count and each vault's bytes equal to the photos they count (ADR 0032).",
    hidden:
      "Call a database's insert, patch, replace, or delete directly by name, so the table it writes is visible; write photos tables through packages/platform/convex/photos/write.ts (ADR 0032).",
  },
});
