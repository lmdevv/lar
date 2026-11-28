import { createHash } from "node:crypto";

/**
 * What decides a saved file's content, as text: the arguments that make it and the build that
 * runs them, in the order given.
 */
export type Recipe = ReadonlyArray<string>;

/**
 * A short digest of `recipe` for a saved file's name: a file saved by a recipe that has since
 * changed has another name, so it is never opened again.
 */
export const recipeDigest = (recipe: Recipe): string =>
  createHash("sha256").update(JSON.stringify(recipe)).digest("hex").slice(0, 16);
