import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

/**
 * A temporary folder for films a test file encodes once, as it loads, and copies into each of its
 * tests' libraries (`copyBytes`). The file removes it after its last test.
 */
interface SharedFilms {
  /** Runs the real ffmpeg with `args`, writing the folder's file `name`; answers the file's path. */
  readonly encode: (name: string, args: ReadonlyArray<string>) => Promise<string>;
  /** Writes `text` to the folder's file `name`, such as a subtitle to mux; answers its path. */
  readonly write: (name: string, text: string) => Promise<string>;
  readonly remove: () => Promise<void>;
}

/** Makes an empty folder for a test file's shared films. */
export const makeSharedFilms = async (): Promise<SharedFilms> => {
  const folder = await mkdtemp(join(tmpdir(), "media-shared-films-"));

  return {
    encode: async (name, args) => {
      const output = join(folder, name);

      await promisify(execFile)(process.env["FFMPEG_PATH"] ?? "ffmpeg", [
        "-hide_banner",
        "-nostdin",
        "-v",
        "error",
        "-y",
        ...args,
        output,
      ]);

      return output;
    },
    write: async (name, text) => {
      const output = join(folder, name);

      await writeFile(output, text);

      return output;
    },
    remove: () => rm(folder, { recursive: true, force: true }),
  };
};
