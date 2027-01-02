import { NOT_UPLOADED } from "@lar-media/photos-core/upload-words";

import { FileRefused } from "./file-refused";

const BROKEN = "Uploading doesn't work now. Check the connection, or reload this page.";

/** A file for the worker to hash. */
export interface HashRequest {
  readonly id: number;
  readonly file: File;
}

/** The hash of the file asked for as `id`; null for one that cannot be read any more. */
export interface HashAnswer {
  readonly id: number;
  readonly sha256: string | null;
}

/** The SHA-256 of a file, in lower-case hex, until `signal` says that nobody waits for it. */
export type Hash = (file: File, signal: AbortSignal) => Promise<string>;

/** What a hasher needs of its worker. */
type HashWorker = Pick<Worker, "addEventListener" | "postMessage" | "terminate">;

/** Hashes files in one worker, away from the page. */
export interface Hasher {
  readonly hash: Hash;
  /** Loads the worker's code, so files can be hashed also when the server is then out of reach. */
  readonly load: () => void;
  /** Ends the worker. */
  readonly close: () => void;
}

const startWorker = (): HashWorker =>
  new Worker(new URL("hash-worker.ts", import.meta.url), { type: "module" });

/**
 * Makes a hasher, whose worker starts with `load` or the first file, and starts again when all
 * files that wait are stopped, since it would go on reading them.
 */
export const openHasher = (makeWorker: () => HashWorker = startWorker): Hasher => {
  const asked = new Map<number, PromiseWithResolvers<string>>();
  let worker: HashWorker | null = null;
  let last = 0;

  const close = (): void => {
    worker?.terminate();
    worker = null;
  };

  const start = (): HashWorker => {
    const started = makeWorker();

    started.addEventListener("message", ({ data }: MessageEvent<HashAnswer>) => {
      const waiting = asked.get(data.id);

      asked.delete(data.id);

      if (data.sha256 === null) waiting?.reject(new FileRefused(NOT_UPLOADED.gone));
      else waiting?.resolve(data.sha256);
    });

    // Its code broke, or did not load: the server is away, or was updated since the page opened.
    started.addEventListener("error", () => {
      for (const waiting of asked.values()) waiting.reject(new Error(BROKEN));

      asked.clear();
      close();
    });

    return started;
  };

  const load = (): HashWorker => {
    worker ??= start();

    return worker;
  };

  const hash: Hash = (file, signal) => {
    const waiting = Promise.withResolvers<string>();

    last += 1;

    const request: HashRequest = { id: last, file };

    const leave = (): void => {
      if (asked.delete(request.id)) waiting.reject(signal.reason);

      if (asked.size === 0 && worker !== null) {
        close();
        load();
      }
    };

    asked.set(request.id, waiting);
    signal.addEventListener("abort", leave, { once: true });
    load().postMessage(request, []);

    return waiting.promise.finally(() => signal.removeEventListener("abort", leave));
  };

  return { hash, load: () => void load(), close };
};
