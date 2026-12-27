/** Hashes the files the page sends, so a large one holds up nothing on the screen. */
import { FileRefused } from "./file-refused";
import { hashFile } from "./hash-file";
import type { HashAnswer, HashRequest } from "./hasher";

const answer = async ({ id, file }: HashRequest): Promise<HashAnswer> => {
  try {
    return { id, sha256: await hashFile(file) };
  } catch (cause) {
    if (cause instanceof FileRefused) return { id, sha256: null };

    throw cause;
  }
};

addEventListener("message", ({ data }: MessageEvent<HashRequest>) => {
  // The page hears of any other fault as the worker's `error`.
  void answer(data).then((said) => postMessage(said), reportError);
});
