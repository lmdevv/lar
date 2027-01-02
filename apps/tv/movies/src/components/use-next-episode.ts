import { ViewerAction } from "@lar-media/contracts/diagnostics";
import type { MediaSegment } from "@lar-media/contracts/segments";
import type { EpisodeId, PlayerEpisode } from "@lar-media/movies-core/catalog";
import { NEXT_COUNTDOWN, secondsLeft } from "@lar-media/movies-core/player/next-episode";
import { PlayerPhase } from "@lar-media/movies-core/player/playback-controller";
import type { StillWatchingControl } from "@lar-media/movies-core/player/use-still-watching";
import type { VideoState } from "@lar-media/movies-core/player/video-port";
import { DEFAULT_PREFERENCES, syncedOf } from "@lar-media/movies-core/preferences";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { router } from "expo-router";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";

import {
  atEpisodeEnd,
  countdownLeftMs,
  countdownStart,
  nextEpisodeOffer,
  nextEpisodeParams,
  playingEpisodeId,
} from "@/lib/next-episode";
import type { ClosedCountdown } from "@/lib/next-episode";
import type { TvController, TvSnapshot } from "@/lib/tv-controller";

/** The choice above the video, with the countdown absent while only the viewer can advance. */
export type NextEpisodeAction =
  | {
      readonly kind: "offer";
      readonly episode: PlayerEpisode;
      readonly seconds: number | null;
      readonly play: () => void;
      /** Null once the episode has ended, when no credits are left to watch. */
      readonly dismiss: (() => void) | null;
      readonly leave: () => void;
    }
  | {
      readonly kind: "ask";
      readonly keepWatching: () => void;
      readonly done: () => void;
    };

/** The next-episode overlay state together with the immediate jump for the player bar. */
export interface NextEpisodeState {
  readonly action: NextEpisodeAction | null;
  /** Jumps to the next available episode; null for films, extras, and last episodes. */
  readonly jump: (() => void) | null;
}

/** Counts down to the next episode. A new speed starts the count over, at that speed. */
function useCountdown(
  target: EpisodeId | null,
  media: VideoState | null,
  rate: number,
  advance: (id: EpisodeId) => void,
) {
  const [seconds, setSeconds] = useState(secondsLeft(NEXT_COUNTDOWN.totalMs));
  const closed = useRef<ClosedCountdown | null>(null);

  const elapsed = useEffectEvent((id: EpisodeId) => {
    if (target === id) advance(id);
  });

  const read = useEffectEvent(() => ({
    positionSeconds: media?.positionSeconds ?? 0,
    ended: media?.ended === true,
  }));

  useEffect(() => {
    if (target === null) return undefined;

    const startSeconds = countdownStart(read(), closed.current);
    let endedAt: number | null = null;

    const tick = () => {
      const { positionSeconds, ended } = read();

      endedAt = ended ? (endedAt ?? Date.now()) : null;

      const left = secondsLeft(
        countdownLeftMs({
          startSeconds,
          positionSeconds,
          rate,
          sinceEndMs: endedAt === null ? 0 : Date.now() - endedAt,
        }),
      );

      if (left > 0) {
        setSeconds(left);

        return;
      }

      clearInterval(timer);
      elapsed(target);
    };

    const timer = setInterval(tick, NEXT_COUNTDOWN.stepMs / 4);

    tick();

    return () => {
      clearInterval(timer);
      closed.current = { startSeconds, closedSeconds: read().positionSeconds };
    };
  }, [target, rate]);

  return target === null ? null : seconds;
}

/**
 * Counts going on after a pause as the viewer being there. AVKit keeps Play/Pause to itself while its
 * controls have focus, so the press never reaches the app.
 */
function useResumed(paused: boolean, playing: boolean, resumed: () => void) {
  const wasPaused = useRef(false);

  useEffect(() => {
    if (playing && wasPaused.current) resumed();

    wasPaused.current = paused;
  }, [paused, playing, resumed]);
}

/** Follows the episode on screen. Only a countdown can spend an unattended jump. */
export function useNextEpisode({
  snapshot,
  media,
  segments,
  controller,
  stillWatching,
  held,
  sleepHoldsAutoplay,
  slept,
  onJump,
}: {
  readonly snapshot: TvSnapshot | null;
  readonly media: VideoState | null;
  readonly segments: readonly MediaSegment[];
  readonly controller: TvController | null;
  readonly stillWatching: StillWatchingControl;
  readonly held: boolean;
  readonly sleepHoldsAutoplay: boolean;
  /** True once a sleep timer ran out, until the viewer plays again. */
  readonly slept: boolean;
  /** Called as the viewer jumps to the next episode. */
  readonly onJump: () => void;
}): NextEpisodeState {
  const platform = usePlatform();
  const started = snapshot?.playback?.started;
  const episodeId = playingEpisodeId(started?.episodeId, started?.file.extraTitle);

  const following = usePlatformQuery(
    platform.movies.titles.nextEpisode,
    ...(episodeId === null ? (["skip"] as const) : ([{ episodeId }] as const)),
  );

  const settings = usePlatformQuery(
    platform.core.settings.get,
    ...(episodeId === null ? (["skip"] as const) : []),
  );

  const autoplay =
    settings.status === "success" &&
    (syncedOf(settings.data).autoplayNext ?? DEFAULT_PREFERENCES.autoplayNext);

  const next = following.status === "success" ? following.data : null;
  const nextId = next !== null && next.available ? next.id : null;
  const { acted } = stillWatching;

  const jumpWith = useMemo(
    () =>
      nextId === null
        ? null
        : (how: "next-button" | "play-next") => {
            acted();
            controller?.recordViewerAction(ViewerAction.cases.Episode.make({ how }));
            onJump();
            router.setParams(nextEpisodeParams(nextId));
          },
    [nextId, acted, controller, onJump],
  );

  const jump = useMemo(
    () => (jumpWith === null ? null : () => jumpWith("next-button")),
    [jumpWith],
  );

  const [dismissed, setDismissed] = useState(false);
  const [pending, setPending] = useState<EpisodeId | null>(null);
  const playing = media?.playing === true;

  useEffect(() => {
    if (pending !== null && playing) {
      controller?.recordViewerAction(ViewerAction.cases.Pause.make({ by: "still-watching" }));
      controller?.port.pause();
    }
  }, [pending, playing, controller]);

  const watching = snapshot !== null && PlayerPhase.$is("Playing")(snapshot.phase);

  useResumed(watching && media?.playing === false && !media.ended, playing, stillWatching.acted);

  const durationSeconds = (started?.file.probe.durationMs ?? 0) / 1000;
  const ended = media !== null && atEpisodeEnd({ ...media, durationSeconds, slept });

  const offer =
    held || pending !== null || !watching || media === null
      ? "hidden"
      : nextEpisodeOffer(
          { ...media, ended, durationSeconds, segments },
          { available: next?.available === true, autoplay, dismissed, sleepHoldsAutoplay },
        );

  const seconds = useCountdown(
    offer === "countdown" ? nextId : null,
    media,
    snapshot?.rate ?? 1,
    (id) => {
      if (stillWatching.countdownEnded()) {
        controller?.recordViewerAction(ViewerAction.cases.Episode.make({ how: "countdown" }));
        router.setParams(nextEpisodeParams(id));
      } else setPending(id);
    },
  );

  if (pending !== null) {
    return {
      action: {
        kind: "ask",
        keepWatching: () => {
          stillWatching.continueWatching();
          controller?.recordViewerAction(ViewerAction.cases.Episode.make({ how: "play-next" }));
          router.setParams(nextEpisodeParams(pending));
        },
        done: stillWatching.done,
      },
      jump,
    };
  }

  if (offer === "hidden" || next === null || jumpWith === null) return { action: null, jump };

  return {
    action: {
      kind: "offer",
      episode: next,
      seconds,
      play: () => jumpWith("play-next"),
      dismiss: ended
        ? null
        : () => {
            stillWatching.acted();
            setDismissed(true);
          },
      leave: stillWatching.done,
    },
    jump,
  };
}
