/**
 * Host-side helpers for the core stack suite that need Node directly: the CLI that reads the
 * core's ticket keys, a free port, and the work folder a test scans. This Effect-free leaf may
 * reject or throw; tests let that fail the test.
 */
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { DISK_MARK } from "@lar-media/contracts/photos";
import { TICKET_KEYS_SETTING } from "@lar-media/contracts/ticket";

const platformRoot = join(import.meta.dirname, "..", "..", "..", "..", "packages", "platform");

const convexCli = join(platformRoot, "node_modules", "convex", "bin", "main.js");

/** The core deployment's `LAR_TICKET_KEYS`, read with the CLI that set it; never logged. */
export const ticketKeysText = (): string =>
  execFileSync(process.execPath, [convexCli, "env", "get", TICKET_KEYS_SETTING], {
    cwd: platformRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();

/** Puts a backup's archive in place of the core's database, as an operator does by hand. */
export const importArchive = async (archive: string): Promise<void> => {
  await promisify(execFile)(
    process.execPath,
    [convexCli, "import", "--replace-all", "--yes", archive],
    { cwd: platformRoot },
  );
};

const tryPort = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const server = createServer();

    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });

/** A port nothing listens on now: a random one in 20000–39999 that a listen succeeds on. */
export const freePort = async (): Promise<number> => {
  const candidate = 20_000 + Math.floor(Math.random() * 20_000);

  return (await tryPort(candidate)) ? candidate : freePort();
};

/** A new empty folder under the system's temporary folder. */
export const makeWorkDir = (prefix: string): Promise<string> => mkdtemp(join(tmpdir(), prefix));

/** Makes `folder` with the mark `diskId`, as the folder a server keeps its photos in has it. */
export const markPhotosFolder = async (folder: string, diskId: string): Promise<void> => {
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, DISK_MARK), `${diskId}\n`);
};

/** Removes a folder and everything in it. */
export const removeDir = (path: string): Promise<void> =>
  rm(path, { recursive: true, force: true });

/** A symbolic link at `path` to the folder `target`. */
export const linkFolder = (target: string, path: string): Promise<void> => symlink(target, path);

/** The SHA-256 of a file's bytes, in hex. */
export const fileDigest = async (path: string): Promise<string> =>
  createHash("sha256")
    .update(await readFile(path))
    .digest("hex");

/** The SHA-256 of `bytes`, in hex. */
export const bytesDigest = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

/**
 * Copies the file at `from` to `to` by writing its bytes, making `to`'s folder first, as a person
 * adding a file to a library would. Writing bytes keeps the copy inside the NixOS unit's system call
 * filter (`testing/byte-copies.ts`).
 */
export const addFile = async (from: string, to: string): Promise<void> => {
  await mkdir(dirname(to), { recursive: true });
  await writeFile(to, await readFile(from));
};

/** Writes `text` to the file at `path`, replacing what it held. */
export const writeText = (path: string, text: string): Promise<void> => writeFile(path, text);

/** Gives the file at `path` the modification time `modified`, as an edit of it would. */
export const touchFile = (path: string, modified: Date): Promise<void> =>
  utimes(path, modified, modified);
