/**
 * Headless Apple TV music playback provider built directly on `@lar-media/player` and
 * `@lar-media/music-core` (`PlaybackController` + `NativeEngine` + `expo-audio` + `RemoteCommands`).
 */
import { describeFailure } from "@lar-media/mobile-core/failure";
import { pagedStore } from "@lar-media/mobile-core/pages";
import { artSource } from "@lar-media/music-core/media-url";
import { asQueueItemId, asTrackId } from "@lar-media/music-core/models";
import type { QueueItemId, Track, TrackId } from "@lar-media/music-core/models";
import { openExpoOutput } from "@lar-media/music-core/player/expo-audio-output";
import type { LockScreenPlayers } from "@lar-media/music-core/player/expo-audio-output";
import { NativeEngine } from "@lar-media/music-core/player/native-engine";
import { lockScreenControls } from "@lar-media/music-core/player/native-host";
import type { RemoteCommandEvents, RemoteCommands } from "@lar-media/music-core/player/native-host";
import {
  isPlaying,
  nextRepeat,
  nowPlayingOf,
  playsOnIos,
  queueItemOf,
  statusOf,
} from "@lar-media/music-core/player/player-state";
import type {
  NowPlaying,
  PlayerStatus,
  QueueItem,
} from "@lar-media/music-core/player/player-state";
import { positionTicker } from "@lar-media/music-core/player/position-ticker";
import type { PositionTicker } from "@lar-media/music-core/player/position-ticker";
import { makeDeviceReporter } from "@lar-media/player/device-reports";
import { slotListens } from "@lar-media/player/listen-store";
import { PlaybackController } from "@lar-media/player/playback-controller";
import type {
  MusicCommands,
  NowPlayingControls,
  QueueEntry,
  QueueState,
  ResumePoint,
} from "@lar-media/player/playback-controller";
import { makePlaybackReporter } from "@lar-media/player/playback-reports";
import { queueStateOf, useQueueListing } from "@lar-media/player/queue-listing";
import type { QueueRow } from "@lar-media/player/queue-listing";
import type { RepeatMode } from "@lar-media/player/queue-order";
import { ticketSources } from "@lar-media/player/source-resolver";
import { settingOfQuality } from "@lar-media/player/stream-quality";
import type { StreamQuality, StreamQualitySetting } from "@lar-media/player/stream-quality";
import { createMediaServer } from "@lar-media/sdk/promise";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { Option, Schema } from "effect";
import { requireNativeModule } from "expo";
import type { EventEmitter } from "expo";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ReactNode } from "react";
import { AppState } from "react-native";

import { appKeychains } from "@/lib/keychains";
import { tvMusicStorageKey } from "@/lib/player-helpers";
import { clampSeekPosition } from "@/lib/routes";

const POSITION_INTERVAL_MS = 250;

const EMPTY_ENTRIES: ReadonlyArray<QueueEntry<Track>> = [];

const StoredQuality = Schema.Literals(["lossless", "high", "data-saver"]);

const StoredResume = Schema.fromJsonString(
  Schema.Struct({ itemId: Schema.String, positionMs: Schema.Finite }),
);

const readStored = (key: string): string | null => appKeychains().own.read(key);

const writeStored = (key: string, value: string | null): void => {
  appKeychains().own.write(key, value);
};

const loadQuality = (qualityKey: string): StreamQuality =>
  Option.getOrElse(Schema.decodeUnknownOption(StoredQuality)(readStored(qualityKey)), () => "high");

const tvQualityOf = (setting: StreamQualitySetting): StreamQuality => {
  if (setting === "low") return "data-saver";

  return setting === "original" ? "lossless" : "high";
};

const resumeStoreFor = (resumeKey: string) => ({
  load: (): ResumePoint | null =>
    Option.getOrNull(Schema.decodeUnknownOption(StoredResume)(readStored(resumeKey))),
  save: (point: ResumePoint | null): void => {
    writeStored(resumeKey, point === null ? null : Schema.encodeSync(StoredResume)(point));
  },
});

const serverEntry = (row: QueueRow): QueueEntry<Track> => ({
  itemId: row.itemId,
  autoplay: row.autoplay,
  track: row.track,
});

const serverTime = async (platform: PlatformSdk): Promise<number> =>
  (await platform.core.server.time({})).serverTime;

/** Playback state and controls exposed across Lar Music TV screens. */
export interface TvMusicPlayerState {
  readonly mediaUrl: string;
  readonly status: PlayerStatus;
  readonly nowPlaying: NowPlaying | null;
  readonly queue: ReadonlyArray<QueueItem>;
  readonly index: number;
  readonly shuffle: boolean;
  readonly repeat: RepeatMode;
  readonly quality: StreamQuality;
  readonly error: string | null;
  readonly queueError: string | null;
  readonly play: (
    trackIds: ReadonlyArray<TrackId>,
    index?: number,
    shuffle?: boolean,
  ) => Promise<void>;
  readonly toggle: () => Promise<void>;
  readonly next: () => Promise<void>;
  readonly previous: () => Promise<void>;
  readonly seek: (positionMs: number) => void;
  readonly jump: (itemId: QueueItemId) => Promise<void>;
  readonly toggleShuffle: () => Promise<void>;
  readonly cycleRepeat: () => Promise<void>;
  readonly setQuality: (quality: StreamQuality) => void;
  readonly retry: () => void;
  readonly retryQueue: () => void;
}

/** Live playback position and duration for the active song. */
export interface TvPlaybackPosition {
  readonly positionMs: number;
  readonly durationMs: number;
}

const TvPlayerContext = createContext<TvMusicPlayerState | null>(null);

const TvTickerContext = createContext<PositionTicker | null>(null);

const TvDurationContext = createContext(0);

interface TvAudioRig {
  readonly controller: PlaybackController;
  readonly ticker: PositionTicker;
  readonly qualityKey: string;
  readonly setAlive: (active: boolean) => void;
}

interface DirectFailure {
  readonly id: number;
  readonly message: string;
  readonly retry: () => Promise<void>;
}

const createTvAudioRig = (platform: PlatformSdk, mediaUrl: string, userId: string): TvAudioRig => {
  const resumeKey = tvMusicStorageKey("tv.music.resume", mediaUrl, userId);
  const listensKey = tvMusicStorageKey("tv.music.listens", mediaUrl, userId);
  const qualityKey = tvMusicStorageKey("tv.music.quality", mediaUrl, userId);
  let alive = true;

  const assertAlive = (): void => {
    if (!alive) throw new Error("Playback session ended");
  };

  const remoteCommands = requireNativeModule<
    EventEmitter<RemoteCommandEvents> & Pick<RemoteCommands, "stamp"> & LockScreenPlayers
  >("RemoteCommands");

  const engine = new NativeEngine((url) => openExpoOutput(url, remoteCommands), {
    mark: () => undefined,
    now: () => performance.now(),
  });

  const reports = makePlaybackReporter({ platform: "tvos", now: Date.now });
  const mediaServer = createMediaServer({ url: mediaUrl, session: platform.session });

  const deviceReports = makeDeviceReporter({
    platform: "tvos",
    now: Date.now,
    send: (request) =>
      alive ? mediaServer.reportDeviceEvents(request) : Promise.resolve("signed-out"),
    loaded: () => controller.loadedPlayback(),
  });

  const controls = lockScreenControls(engine, remoteCommands, deviceReports);

  const nowPlaying: NowPlayingControls = {
    setHandlers: controls.setHandlers,
    commanded: controls.commanded,
    show: (track, playing, positionMs) => {
      controls.show(
        track === null
          ? null
          : { ...track, artUrl: artSource(mediaUrl, track.artUrl, 1024)?.uri ?? null },
        playing,
        positionMs,
      );
    },
  };

  const sources = ticketSources(
    async (trackId) => {
      assertAlive();
      const started = await platform.music.play.start({ trackId: asTrackId(trackId) });

      assertAlive();

      return started;
    },
    {
      now: Date.now,
      baseUrl: mediaUrl,
      describe: describeFailure,
    },
  );

  const commands: MusicCommands = {
    play: async (trackIds, index, shuffle) => {
      assertAlive();
      const listed = { trackIds: trackIds.map(asTrackId) };
      const started = index === undefined ? listed : { ...listed, index };

      const result = await platform.music.queue.play(
        shuffle === undefined ? started : { ...started, shuffle },
      );

      assertAlive();

      return result;
    },
    track: async (trackId) => {
      assertAlive();
      const track = await platform.music.tracks.get({ trackId: asTrackId(trackId) });

      assertAlive();

      return track;
    },
    jump: async (itemId, options) => {
      assertAlive();

      const revision = await platform.music.queue.jump({
        itemId: asQueueItemId(itemId),
        ...options,
      });

      assertAlive();

      return revision;
    },
    report: async (trackId, playbackId) => {
      assertAlive();
      await platform.music.play.report({ trackId: asTrackId(trackId), playbackId });
    },
    end: async (listens, clockOffsetMs) => {
      assertAlive();
      await platform.music.play.end({
        listens: listens.map((listen) => ({ ...listen, trackId: asTrackId(listen.trackId) })),
        clockOffsetMs,
      });
    },
    serverTime: async () => {
      assertAlive();
      const time = await serverTime(platform);

      assertAlive();

      return time;
    },
  };

  const controller = new PlaybackController(
    commands,
    sources,
    { mse: null, create: () => engine },
    {
      canPlay: playsOnIos,
      now: Date.now,
      monotonicNow: () => performance.now(),
      settings: { quality: loadQuality(qualityKey), volume: 1, gapless: true },
      saveQuality: (quality) => {
        writeStored(qualityKey, quality);

        if (alive) {
          void platform.core.settings
            .set({ streamQuality: settingOfQuality(quality) })
            .catch(() => undefined);
        }
      },
      saveVolume: () => undefined,
      nowPlaying,
      resume: resumeStoreFor(resumeKey),
      listens: slotListens({
        read: () => readStored(listensKey),
        write: (text) => writeStored(listensKey, text),
      }),
      utcOffsetMinutes: (at) => -new Date(at).getTimezoneOffset(),
      describe: describeFailure,
      reports,
    },
  );

  const ticker = positionTicker(
    () => controller.positionMs(),
    [controller.onPosition],
    POSITION_INTERVAL_MS,
  );

  return {
    controller,
    ticker,
    qualityKey,
    setAlive: (active) => {
      alive = active;
    },
  };
};

/**
 * Provides persistent Apple TV audio playback across tabs, detail views, and Now Playing.
 * Mounts only when signed in and invalidates in-flight commands and listens before releasing
 * playback on profile switch or sign-out.
 */
export function TvMusicPlayerProvider({
  mediaUrl,
  userId,
  children,
}: {
  readonly mediaUrl: string;
  readonly userId: string;
  readonly children: ReactNode;
}) {
  const platform = usePlatform();
  const [rig] = useState<TvAudioRig>(() => createTvAudioRig(platform, mediaUrl, userId));
  const [directFailure, setDirectFailure] = useState<DirectFailure | null>(null);
  const directSeqRef = useRef(0);
  const failedControllerRef = useRef<(() => Promise<void>) | null>(null);

  useEffect(() => {
    rig.setAlive(true);
    const stop = rig.controller.start();

    return () => {
      rig.setAlive(false);
      rig.controller.release();
      stop();
    };
  }, [rig]);

  const settingsQuery = usePlatformQuery(platform.core.settings.get, {});

  useEffect(() => {
    if (settingsQuery.status !== "success") return;

    const { user, device } = settingsQuery.data;

    rig.controller.applySettings({
      quality:
        device?.streamQuality === undefined
          ? loadQuality(rig.qualityKey)
          : tvQualityOf(device.streamQuality),
      volume: device?.volume ?? 1,
      gapless: user.gapless,
    });
  }, [rig, settingsQuery]);

  const queueInfo = usePlatformQuery(platform.music.queue.get);
  const listing = useQueueListing(platform, pagedStore);

  const queue: QueueState<Track> | null = useMemo(
    () =>
      queueInfo.status === "success" && listing !== null
        ? queueStateOf(queueInfo.data, listing, serverEntry)
        : null,
    [queueInfo, listing],
  );

  useEffect(() => {
    if (queue !== null) rig.controller.sync(queue);
  }, [rig, queue]);

  const snapshot = useSyncExternalStore(rig.controller.subscribe, rig.controller.getSnapshot);
  const [foreground, setForeground] = useState(() => AppState.currentState === "active");

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (next) => {
      setForeground(next === "active");
    });

    return () => subscription.remove();
  }, []);

  const playing = isPlaying(snapshot, snapshot.engineStatus === "playing");

  useEffect(() => {
    rig.ticker.update({ playing, foreground });
  }, [rig, playing, foreground]);

  const heroArt = useMemo(
    () => (track: Track) => artSource(mediaUrl, track.artUrl, 1024)?.uri ?? null,
    [mediaUrl],
  );

  const thumbArt = useMemo(
    () => (track: Track) => artSource(mediaUrl, track.artUrl, 256)?.uri ?? null,
    [mediaUrl],
  );

  const entries = queue?.entries ?? EMPTY_ENTRIES;
  const currentId = snapshot.current ?? queue?.current ?? null;
  const currentIndex = currentId === null ? -1 : entries.findIndex((e) => e.itemId === currentId);
  const currentEntry = currentIndex >= 0 ? (entries[currentIndex] ?? null) : null;

  const nowPlaying = useMemo(
    () => (currentEntry === null ? null : nowPlayingOf(currentEntry, heroArt)),
    [currentEntry, heroArt],
  );

  const queueItems = useMemo(
    () => entries.map((entry) => queueItemOf(entry, thumbArt)),
    [entries, thumbArt],
  );

  const status = statusOf(
    queue === null || (currentEntry === null && !queue.complete)
      ? null
      : { hasCurrent: currentEntry !== null },
    snapshot,
    null,
  );

  const queueError = queueInfo.status === "error" ? describeFailure(queueInfo.error) : null;
  const shuffle = queue?.shuffle ?? false;
  const repeat: RepeatMode = queue?.repeat ?? "off";

  const engineErrored = snapshot.engineStatus === "error";
  const engineFailureVisible = engineErrored && snapshot.error !== null;
  const error = engineFailureVisible ? snapshot.error : (directFailure?.message ?? snapshot.error);

  const latestRef = useRef({
    shuffle,
    repeat,
    durationMs: nowPlaying?.durationMs ?? 0,
    engineFailureVisible,
    engineErrored,
    directFailure,
  });

  latestRef.current = {
    shuffle,
    repeat,
    durationMs: nowPlaying?.durationMs ?? 0,
    engineFailureVisible,
    engineErrored,
    directFailure,
  };

  const value = useMemo<TvMusicPlayerState>(() => {
    const runControllerCommand = async (run: () => Promise<void>): Promise<void> => {
      setDirectFailure(null);
      await run();

      const after = rig.controller.getSnapshot();

      if (after.error !== null && after.engineStatus !== "error") {
        failedControllerRef.current = () => runControllerCommand(run);
      } else {
        failedControllerRef.current = null;
      }
    };

    const runDirectCommand = async <Result,>(run: () => Promise<Result>): Promise<void> => {
      const id = directSeqRef.current + 1;

      directSeqRef.current = id;
      setDirectFailure(null);

      try {
        await run();
        setDirectFailure((current) => (current !== null && current.id === id ? null : current));
      } catch (cause) {
        setDirectFailure({
          id,
          message: describeFailure(cause),
          retry: () => runDirectCommand(run),
        });
      }
    };

    return {
      mediaUrl,
      status,
      nowPlaying,
      queue: queueItems,
      index: currentIndex,
      shuffle,
      repeat,
      quality: snapshot.quality,
      error,
      queueError,
      play: (trackIds, index, withShuffle) =>
        runControllerCommand(() => rig.controller.playTracks(trackIds, index, withShuffle)),
      toggle: () => runControllerCommand(() => rig.controller.togglePlay()),
      next: () => runControllerCommand(() => rig.controller.next()),
      previous: () => runControllerCommand(() => rig.controller.previous()),
      seek: (positionMs) => {
        rig.controller.seek(clampSeekPosition(positionMs, latestRef.current.durationMs));
      },
      jump: (itemId) => runControllerCommand(() => rig.controller.jump(itemId)),
      toggleShuffle: () =>
        runDirectCommand(() => platform.music.queue.shuffle({ on: !latestRef.current.shuffle })),
      cycleRepeat: () =>
        runDirectCommand(() =>
          platform.music.queue.repeat({ mode: nextRepeat(latestRef.current.repeat) }),
        ),
      setQuality: (nextQuality) => {
        rig.controller.setQuality(nextQuality);
      },
      retry: () => {
        if (latestRef.current.engineFailureVisible) {
          rig.controller.retry();

          return;
        }

        if (latestRef.current.directFailure !== null) {
          void latestRef.current.directFailure.retry();

          return;
        }

        if (latestRef.current.engineErrored) {
          rig.controller.retry();

          return;
        }

        if (failedControllerRef.current !== null) {
          void failedControllerRef.current();

          return;
        }

        rig.controller.retry();
      },
      retryQueue: () => {
        if (queueInfo.status === "error") queueInfo.retry();
      },
    };
  }, [
    mediaUrl,
    status,
    nowPlaying,
    queueItems,
    currentIndex,
    shuffle,
    repeat,
    snapshot.quality,
    error,
    queueError,
    rig,
    platform.music.queue,
    queueInfo,
  ]);

  return (
    <TvPlayerContext.Provider value={value}>
      <TvTickerContext.Provider value={rig.ticker}>
        <TvDurationContext.Provider value={nowPlaying?.durationMs ?? 0}>
          {children}
        </TvDurationContext.Provider>
      </TvTickerContext.Provider>
    </TvPlayerContext.Provider>
  );
}

/** Reads the Lar Music TV playback state and actions. */
export const useTvPlayer = (): TvMusicPlayerState => {
  const value = useContext(TvPlayerContext);

  if (value === null) throw new Error("useTvPlayer must be used inside TvMusicPlayerProvider");

  return value;
};

/** Subscribes to the live playback position in milliseconds for progress bars and synced lyrics. */
export const useTvPosition = (): TvPlaybackPosition => {
  const ticker = useContext(TvTickerContext);

  if (ticker === null) throw new Error("useTvPosition must be used inside TvMusicPlayerProvider");

  const positionMs = useSyncExternalStore(ticker.subscribe, ticker.read);
  const durationMs = useContext(TvDurationContext);

  return useMemo(() => ({ positionMs, durationMs }), [positionMs, durationMs]);
};
