import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";

const isMissing = (cause: unknown): boolean =>
  cause instanceof Error && "code" in cause && cause.code === "ENOENT";

/** Reads a UTF-8 file, resolving `null` when it does not exist. */
export const readTextFile = (path: string): Promise<string | null> =>
  readFile(path, "utf8").catch((cause: unknown) => {
    if (isMissing(cause)) return null;

    throw cause instanceof Error ? cause : new Error(`Could not read ${path}`, { cause });
  });

/** Reads a file's bytes as base64. */
export const readBase64File = async (path: string): Promise<string> =>
  (await readFile(path)).toString("base64");

/**
 * Writes a file readable only by the current user (mode 0600) inside a 0700 directory. The write
 * goes to a temporary file first so a crash never leaves half a config behind.
 */
export const writePrivateFile = async (path: string, text: string): Promise<void> => {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });

  const temporary = `${path}.${String(process.pid)}.tmp`;

  await writeFile(temporary, text, { encoding: "utf8", mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, path);
};

/**
 * Reads all of stdin as UTF-8, for secrets piped in rather than passed as flags. The bytes are
 * decoded together, so a character split across two chunks stays whole.
 */
export const readStdin = async (): Promise<string> => {
  const chunks: Array<Buffer> = [];

  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8"));
  }

  return Buffer.concat(chunks).toString("utf8");
};

/** Runs `program` with `args` attached to this terminal and resolves with its exit code. */
export const runAttached = (program: string, args: ReadonlyArray<string>): Promise<number> =>
  new Promise((resolve, reject) => {
    const child = spawn(program, [...args], { stdio: "inherit" });

    child.on("error", reject);
    child.on("close", (code) => {
      resolve(code ?? 1);
    });
  });

/** What a walk finds: a file and whether it is a plain one, or a folder it could not read. */
export type Walked =
  | { readonly path: string; readonly plain: boolean }
  | { readonly path: string; readonly unread: unknown };

/**
 * The files in a folder and the folders under it, in name order. It leaves out names that start
 * with a dot, which are the system's or hidden, and follows no link, which may lead anywhere. A
 * folder that cannot be read, or is gone by its turn, does not end the walk.
 */
export async function* walk(folder: string): AsyncGenerator<Walked, void> {
  const entries = await readdir(folder, { withFileTypes: true }).catch((cause: unknown) => ({
    unread: cause,
  }));

  if ("unread" in entries) {
    yield { path: folder, unread: entries.unread };

    return;
  }

  const shown = entries
    .filter((entry) => !entry.name.startsWith("."))
    .toSorted((left, right) => (left.name < right.name ? -1 : 1));

  for (const entry of shown) {
    const path = join(folder, entry.name);

    if (entry.isDirectory()) yield* walk(path);
    else yield { path, plain: entry.isFile() };
  }
}

/** The SHA-256 of a file, in lower-case hex. */
export const hashFile = async (path: string): Promise<string> => {
  const hash = createHash("sha256");

  await pipeline(createReadStream(path), hash);

  return hash.digest("hex");
};

/** The bytes of a file from `start` to before `end`; fewer when it ends before. */
export const readRange = async (
  path: string,
  start: number,
  end: number,
): Promise<Uint8Array<ArrayBuffer>> => {
  const bytes = new Uint8Array(new ArrayBuffer(end - start));
  let read = 0;

  for await (const chunk of createReadStream(path, { start, end: end - 1 })) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");

    bytes.set(part, read);
    read += part.length;
  }

  return bytes.subarray(0, read);
};

/** What is at a path: a folder or not, its size, and when it was last changed, in milliseconds. */
export const infoOf = async (
  path: string,
): Promise<{ readonly folder: boolean; readonly bytes: number; readonly modifiedAt: number }> => {
  const info = await stat(path);

  return {
    folder: info.isDirectory(),
    bytes: info.size,
    modifiedAt: info.mtimeMs,
  };
};
