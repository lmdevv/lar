import { ProgressReport } from "@lar-media/sdk/effect";
import type { PlayerPort } from "@lar-media/sdk/effect";

import type { DownloadEngine } from "@/session/download-engine";

const RECORD_EVERY_MS = 10_000;

/**
 * Records one viewing of download `downloadId` on `player` with `engine`, as the player plays it:
 * where it got to and how long its picture played (`ProgressReport.meterViewing`), at each player
 * event but a stall, every 10 seconds while it plays, and once more as it stops.
 *
 * @returns The function that stops recording, which records the viewing a last time.
 */
export const recordDownloadViewing = (
  engine: Pick<DownloadEngine, "played">,
  player: PlayerPort,
  downloadId: string,
  durationMs: number,
): (() => void) => {
  const meter = ProgressReport.meterViewing(player);

  const record = () => {
    const positionMs = player.positionMs();

    if (positionMs > 0) engine.played(downloadId, positionMs, durationMs, meter.viewing());
  };

  const unsubscribe = player.subscribe((event) => {
    if (event !== "waiting") record();
  });

  const timer = setInterval(() => {
    if (!player.isPaused()) record();
  }, RECORD_EVERY_MS);

  return () => {
    unsubscribe();
    clearInterval(timer);
    meter.stop();
    record();
  };
};
