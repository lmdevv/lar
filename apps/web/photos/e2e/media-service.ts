import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { MEDIA_ROUTES } from "@lar-media/contracts/media-playback";
import { expect } from "@playwright/test";

import { isConnected } from "./media-health";
import type { StackEnv } from "./stack-env";

const mediaDir = fileURLToPath(new URL("../../../media", import.meta.url));

/** A running media server. */
export interface MediaService {
  /** Stops it and resolves once it exited. */
  readonly stop: () => Promise<void>;
}

/** Builds the media server from source. */
export const buildMediaService = (): void => {
  execFileSync(process.execPath, [`${mediaDir}/scripts/build.ts`], { stdio: "pipe" });
};

/**
 * Starts the built media server against `stack`, with `libraryRoot` approved and what it makes of
 * photos kept in `photosDir`, and resolves once it is signed in to the core.
 */
export const startMediaService = async (
  stack: StackEnv,
  { libraryRoot, photosDir }: { readonly libraryRoot: string; readonly photosDir: string },
): Promise<MediaService> => {
  const child = spawn(process.execPath, [`${mediaDir}/dist/main.js`], {
    env: {
      PATH: process.env["PATH"] ?? "",
      ...stack.mediaEnv,
      LIBRARY_ROOTS: libraryRoot,
      PHOTOS_DIR: photosDir,
      HARDWARE_ACCELERATION: "none",
      MIN_FREE_TRANSCODE_MB: "1",
    },
  });

  let logs = "";

  const collect = (chunk: Buffer): void => {
    logs += chunk.toString("utf8");
  };

  child.stdout.on("data", collect);
  child.stderr.on("data", collect);

  const exited = new Promise<void>((resolve) => {
    child.on("close", () => resolve());
  });

  const connected = async (): Promise<boolean> =>
    isConnected(
      await fetch(`${stack.mediaUrl}${MEDIA_ROUTES.health}`)
        .then((response) => response.text())
        .catch(() => ""),
    );

  await expect
    .poll(async () => (child.exitCode === null ? connected() : Promise.reject(new Error(logs))), {
      timeout: 30_000,
    })
    .toBe(true);

  return {
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");

      await exited;
    },
  };
};
