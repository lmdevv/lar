import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Reads a UTF-8 file; null when it is missing or can't be read. It blocks, like
 * {@link replaceFile}, because the app reads its settings before it opens a window.
 */
export const readTextFile = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

/**
 * Writes `text` to `path` all at once: to a new file beside it, then renamed over it, so a crash or
 * a full disk mid-write leaves the old file whole. It blocks, so a save made while the window
 * closes finishes before the app quits.
 *
 * @throws When the file can't be written; the old file is then unchanged and nothing is left beside it.
 */
export const replaceFile = (path: string, text: string): void => {
  const temporary = `${path}.${randomUUID()}.tmp`;

  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(temporary, text);
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });

    throw error;
  }
};
