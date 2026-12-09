import type { PlatformSdk } from "@lar-media/sdk/promise";
import { usePlatform } from "@lar-media/sdk/react";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

import { messageOf } from "./failure";
import { GuestQueue } from "./guest-queue";
import { browserEngines } from "./browser-engine";
import { setMediaSessionHandlers, showNowPlaying } from "./media-session";
import type { ControllerSnapshot, QueueState } from "./playback-controller";
import { PlaybackController } from "./playback-controller";
import { ticketSources } from "./source-resolver";

/** A song's public facts, as the guest playback reads answer them: nothing personal to anyone. */
export type GuestTrack = Awaited<
  ReturnType<PlatformSdk["music"]["playback"]["tracks"]>
>["page"][number];

const createGuestPlayer = (
  platform: PlatformSdk,
  tracks: ReadonlyArray<GuestTrack>,
  baseUrl: string,
) => {
  const listeners = new Set<() => void>();

  const queue = new GuestQueue(tracks, (state) => {
    order = state;
    controller.sync(state);

    for (const listener of listeners) listener();
  });

  let order = queue.state();

  /** The queue in play order, which shuffling changes, as an external store. */
  const playOrder = {
    subscribe: (listener: () => void) => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
    read: () => order,
  };

  const sources = ticketSources(
    async (id) => {
      const track = await queue.track(id);

      return platform.music.play.start({ trackId: track.id });
    },
    { now: Date.now, baseUrl, describe: messageOf },
  );

  const controller = new PlaybackController(
    {
      play: queue.play,
      track: queue.track,
      jump: queue.jump,
      report: async (id, playbackId) => {
        const track = await queue.track(id);
        await platform.music.play.report({ trackId: track.id, playbackId });
      },
    },
    sources,
    browserEngines(),
    {
      canPlay: () => false,
      now: Date.now,
      monotonicNow: () => performance.now(),
      settings: { quality: "high", volume: 1, gapless: true },
      saveQuality: () => {},
      saveVolume: () => {},
      resume: { load: () => null, save: () => {} },
      describe: messageOf,
      nowPlaying: {
        setHandlers: setMediaSessionHandlers,
        commanded: () => {},
        show: (track, playing, position) =>
          showNowPlaying(
            track === null
              ? null
              : {
                  ...track,
                  artUrl: track.artUrl === null ? null : `${baseUrl}${track.artUrl}`,
                },
            playing,
            position,
          ),
      },
    },
  );

  return { controller, queue, playOrder };
};

type GuestPlayer = {
  readonly controller: PlaybackController;
  readonly state: ControllerSnapshot;
  /** The share's songs in the order they play: the share's own, or shuffled. */
  readonly queue: QueueState<GuestTrack>;
};

/** Plays only a share's supplied songs, with no settings, Connect, Jam, or catalog subscriptions. */
export const useGuestPlayer = (tracks: ReadonlyArray<GuestTrack>, baseUrl: string): GuestPlayer => {
  const platform = usePlatform();

  const [{ controller, queue, playOrder }] = useState(() =>
    createGuestPlayer(platform, tracks, baseUrl),
  );

  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const order = useSyncExternalStore(playOrder.subscribe, playOrder.read);
  useEffect(() => {
    const stop = controller.start();
    controller.sync(queue.state());

    return () => {
      stop();
    };
  }, [controller, queue]);

  return { controller, state, queue: order };
};

/** Reads the shown entry's position as soon as the controller sets it. */
export const useGuestPosition = (controller: PlaybackController, itemId: string | null): number => {
  const read = useCallback(
    () => (itemId === null ? 0 : controller.sampledPositionMs(itemId)),
    [controller, itemId],
  );

  return useSyncExternalStore(controller.onPosition, read);
};
