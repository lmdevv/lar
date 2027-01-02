import { createHash } from "node:crypto";

/**
 * A short digest of `recipe` for a saved file's name: a file saved by a recipe that has since
 * changed has another name, so it is never opened again.
 */
export const recipeDigest = (recipe: ReadonlyArray<string>): string =>
  createHash("sha256").update(JSON.stringify(recipe)).digest("hex").slice(0, 16);
