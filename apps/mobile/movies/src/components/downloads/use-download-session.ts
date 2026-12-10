import { MediaFileNotFound } from "@lar-media/contracts/media-playback";
import { ProgressReport } from "@lar-media/sdk/effect";
import type { Playback, PlayerPort } from "@lar-media/sdk/effect";
import { Result } from "effect";
import { useEffect, useState } from "react";

import { downloadFor } from "@/lib/downloads/model";
import { downloadPlayback } from "@/lib/downloads/playback";
import { useDownloads } from "@/session/downloads";

const RECORD_EVERY_MS = 10_000;

/**
 * The playback of download `downloadId` and its progress from `player`, which reaches the core
 * later with `movies.play.reportOffline`; null for no download, or while the downloads load. Each
 * time the player opens the download is one viewing (`ProgressReport.meterViewing`). A download
 * that is gone or not ready fails as a missing file.
 */
export const useDownloadSession = (
  downloadId: string | null,
  player: PlayerPort | null,
): Result.Result<Playback.Playback, MediaFileNotFound> | null => {
  const { engine, snapshot } = useDownloads();
  const download = snapshot === null ? undefined : downloadFor(snapshot.store, downloadId);

  const open = (): Result.Result<Playback.Playback, MediaFileNotFound> | null => {
    if (downloadId === null || engine === null) return null;

    const playback =
      download === undefined
        ? null
        : downloadPlayback(
            download,
            {
              video: engine.videoUri(download) ?? "",
              subtitle: (trackId) => engine.subtitleUri(download, trackId),
            },
            Date.now(),
          );

    return playback === null
      ? Result.fail(new MediaFileNotFound({ fileId: downloadId }))
      : Result.succeed(playback);
  };

  const [result, setResult] = useState(open);

  if (result === null && engine !== null && downloadId !== null) setResult(open());

  const durationMs = download?.delivery?.durationMs ?? 0;
  const playing = result !== null && Result.isSuccess(result);

  useEffect(() => {
    if (!playing || engine === null || player === null || downloadId === null) return undefined;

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
  }, [playing, engine, player, downloadId, durationMs]);

  return result;
};
