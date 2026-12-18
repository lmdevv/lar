import { DeviceObservation } from "@lar-media/contracts/diagnostics";
import { usePlatformQuery } from "@lar-media/sdk/react";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { Brand } from "effect";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { activeDevice, deviceReports, ownDevices, yieldsTo } from "./connect-devices";
import type { ConnectTarget, Device, DevicePlayback } from "./connect-devices";
import { ConnectPlayer, systemConnectClock } from "./connect-player";
import type { ConnectCommands, ConnectOutput } from "./connect-player";
import { type DeviceReports, NO_DEVICE_REPORTS, tellDevice } from "./device-reports";
import type { ControllerSnapshot, PlaybackController } from "./playback-controller";
import { usePlaybackSleep } from "./sleep";
import type { NativeSleep } from "./sleep";
import { speakForDevice } from "./tab-lead";
import type { TabLead, TabLocks } from "./tab-lead";

/** How often the device list looks again for devices that went quiet, as time passes. */
const ONLINE_CHECK_MS = 5000;

/** Songs an album load reads at most, as the album screen's play button does. */
const ALBUM_LIMIT = 1000;

/** Songs asked for per page of an album; the core caps a page to what one call may read. */
const ALBUM_PAGE = 100;

/** The lock the tabs of one browser elect their device's voice with. */
const LEAD_LOCK = "lar.music.connect";

type Sdk = PlatformSdk;

type Report = Parameters<Sdk["core"]["connect"]["player"]["report"]>[0];

type ReportedPlayback = Exclude<Report["playback"], null>;

/** A device id as the core's commands take it. */
type DeviceId = Parameters<Sdk["core"]["connect"]["targets"]["control"]>[0]["deviceId"];

/** An item as Connect's commands take it: a song or an album, as `core.connect.targets.load` does. */
export type MusicItem = Extract<
  Parameters<Sdk["core"]["connect"]["targets"]["load"]>[0]["item"],
  { readonly domain: "music" }
>;

type MusicRef = ReportedPlayback["item"] & { readonly domain: "music" };

type TrackRef = Extract<MusicRef["ref"], { readonly type: "track" }>;

type AlbumId = Parameters<Sdk["music"]["albums"]["tracks"]>[0]["albumId"];

/** Ids the core answered in its own lists and requests, handed back to it. */
const asDeviceId = Brand.nominal<DeviceId>();

const asTrackId = Brand.nominal<TrackRef["id"]>();

const asAlbumId = Brand.nominal<AlbumId>();

const asSessionId = Brand.nominal<NonNullable<ReportedPlayback["session"]>>();

const connectCommands = (platform: Sdk, controller: PlaybackController): ConnectCommands => ({
  report: async (song, applied, output) => {
    const playback: ReportedPlayback | null =
      song === null
        ? null
        : {
            item: { domain: "music", ref: { type: "track", id: asTrackId(song.trackId) } },
            playing: song.playing,
            positionMs: song.positionMs,
          };

    const { sessionId } = controller;

    const { reportedAt } = await platform.core.connect.player.report({
      output,
      playback:
        playback === null || sessionId === undefined
          ? playback
          : { ...playback, session: asSessionId(sessionId) },
      applied,
    });

    return reportedAt;
  },
  albumTracks: async (albumId) => {
    const collect = async (
      cursor: string | null,
      loaded: ReadonlyArray<string>,
    ): Promise<ReadonlyArray<string>> => {
      const page = await platform.music.albums.tracks({
        albumId: asAlbumId(albumId),
        paginationOpts: { numItems: ALBUM_PAGE, cursor },
      });

      if (!page.isDone && page.continueCursor === cursor) {
        throw new Error("The album's songs stopped advancing");
      }

      const ids = [...loaded, ...page.page.map((track) => track.id)];

      return page.isDone || ids.length >= ALBUM_LIMIT
        ? ids.slice(0, ALBUM_LIMIT)
        : collect(page.continueCursor, ids);
    };

    return collect(null, []);
  },
});

/** This browser's Web Locks, which elect the tab that speaks for its device; none without them. */
export const browserLocks = (): TabLocks | undefined =>
  typeof navigator !== "undefined" && "locks" in navigator ? navigator.locks : undefined;

/** What decides whether this client speaks for its device, which differs on a phone. */
export interface ConnectHost {
  readonly nativeSleep?: NativeSleep;
  /**
   * The Web Locks that elect one tab of a browser to speak for the browser's device (ADR 0020), or
   * undefined where one app is one device, as on a phone, which speaks for its device at once.
   */
  readonly locks: TabLocks | undefined;
  /**
   * Whether this client plays the person's queue on the core. A phone that plays its own queue of
   * downloads while the server is away does not. It then neither reports nor applies requests,
   * and lists no devices, until it hands that queue back.
   */
  readonly onCore: boolean;
  /**
   * Where this client's sound goes: itself, or a Chromecast or AirPlay receiver it drives, which
   * its reports name (ADR 0018).
   */
  readonly output: ConnectOutput;
  /**
   * Where it tells what it did with each Connect request, when a tab took or lost its device's
   * requests, and when a phone played its own queue; nowhere by default. Read once, as the hook
   * first runs, so no change of it reruns anything Connect decides.
   */
  readonly diagnostics?: DeviceReports;
}

/** Connect as the player sees it: this device, the listener's other devices, and the one it follows. */
export interface ConnectView {
  readonly leading: boolean;
  /** This client's device; null until the core says, or for a session on no device. */
  readonly deviceId: string | null;
  /** The listener's other own devices that are online, newest report first. */
  readonly devices: ReadonlyArray<Device>;
  /** The device whose music the player follows while nothing plays here; null otherwise. */
  readonly remote: Device | null;
  /** Whether a song is loaded here, playing or paused. */
  readonly here: boolean;
  /** The device side, to drop requests the listener's own actions made moot. */
  readonly player: ConnectPlayer;
  /**
   * Makes this tab the one that reports for the browser's device; resolves once it is. A phone app
   * always speaks for its device, so it resolves at once there.
   */
  readonly lead: () => Promise<void>;
  /**
   * What a device plays as it last reported, its position anchor included, which `devices` leaves
   * as it was while nothing shown changes.
   */
  readonly playbackOf: (deviceId: string) => DevicePlayback | null;
  /**
   * Calls `listener` after each report that changes what a device plays or where it stands in it,
   * one that moves only its position anchor included; returns the function that stops calling it.
   */
  readonly onPlayback: (listener: () => void) => () => void;
  /** The server's time now. */
  readonly serverNow: () => number;
}

/**
 * The server time to judge the listed devices' last reports at: read when the list changes, and
 * again every `ONLINE_CHECK_MS` while it lists any, so a device that goes quiet drops out as time
 * passes.
 */
const useCheckedAt = (
  listed: ReadonlyArray<ConnectTarget> | null,
  player: ConnectPlayer,
): number => {
  const [check, setCheck] = useState(() => ({ listed, at: player.serverNow() }));
  let { at } = check;

  if (check.listed !== listed) {
    at = player.serverNow();
    setCheck({ listed, at });
  }

  const active = listed !== null && listed.length > 0;

  useEffect(() => {
    if (!active) return undefined;

    const timer = setInterval(() => {
      const now = player.serverNow();

      setCheck((last) => ({ listed: last.listed, at: now }));
    }, ONLINE_CHECK_MS);

    return () => {
      clearInterval(timer);
    };
  }, [active, player]);

  return at;
};

/**
 * Runs this client as a Connect device for the player (ADR 0018), and lists the listener's other
 * devices. In a browser, one tab reports and applies requests; a tab that plays takes that over,
 * and the tab it took over from lets go of its song. A phone app is one device and speaks for it
 * while it plays the queue on the core. A song held paused here goes when another of the
 * listener's devices plays, so one device at a time plays the queue.
 */
export const useConnect = (
  platform: Sdk,
  controller: PlaybackController,
  local: ControllerSnapshot,
  { locks, onCore, output, nativeSleep, diagnostics: given = NO_DEVICE_REPORTS }: ConnectHost,
): ConnectView => {
  const [diagnostics] = useState(given);
  const me = usePlatformQuery(platform.core.auth.sessions.current);
  const deviceId = me.status === "success" ? (me.data.device?.deviceId ?? null) : null;
  const speaks = deviceId !== null && onCore;

  const [player] = useState(
    () =>
      new ConnectPlayer(
        controller,
        connectCommands(platform, controller),
        systemConnectClock,
        diagnostics,
      ),
  );

  // A phone that plays its own queue of downloads takes no request until it hands it back; it
  // starts out on the core's.
  const onCoreBefore = useRef(true);

  useEffect(() => {
    if (onCoreBefore.current === onCore) return;
    onCoreBefore.current = onCore;
    tellDevice(diagnostics, () =>
      DeviceObservation.cases.ConnectLocalQueue.make({ local: !onCore }),
    );
  }, [onCore, diagnostics]);

  useEffect(() => {
    player.setOutput(output);
  }, [player, output]);

  const [leading, setLeading] = useState(false);
  const election = useRef<TabLead | null>(null);

  useEffect(() => {
    if (!speaks) return undefined;
    let told = false;

    // Only a browser's tabs take the lead from each other; a phone always speaks for its device.
    const onLeading = (now: boolean): void => {
      setLeading(now);

      if (locks === undefined || now === told) return;
      told = now;
      tellDevice(diagnostics, () => DeviceObservation.cases.ConnectLead.make({ leading: now }));
    };

    const lead = speakForDevice(locks, LEAD_LOCK, { player, controller }, onLeading);

    election.current = lead;

    return () => {
      lead.stop();
      election.current = null;
    };
  }, [speaks, locks, player, controller, diagnostics]);

  // Every tab follows the requests, so a tap in a tab that does not lead makes moot the ones it
  // saw; only the tab that leads applies them.
  const requested = usePlatformQuery(
    platform.core.connect.player.requested,
    ...(speaks ? [{}] : (["skip"] as const)),
  );

  useEffect(() => {
    if (requested.status === "success") player.take(requested.data);
  }, [player, requested]);

  // Read on each render: `local`, which re-renders this, changes whenever a song loads here or goes.
  const playingHere = local.engineStatus === "idle" ? null : controller.playingHere();
  const here = playingHere !== null;
  const pausedHere = playingHere !== null && !playingHere.playing;

  const live = local.radio !== null;

  const holding =
    here || (live && local.radio.status !== "paused" && local.radio.status !== "error");

  usePlaybackSleep(
    platform.music.sleep,
    controller,
    player,
    live ? leading || !speaks : leading && here,
    local.volume,
    nativeSleep,
  );

  const heldBefore = useRef(holding);

  // A tab that starts playing speaks for the device. The tab it took the lead from lets go of its
  // song, so that tab takes the lead back only once it plays again.
  useEffect(() => {
    const started = holding && !heldBefore.current;

    heldBefore.current = holding;

    if (started && !leading) void election.current?.take();
  }, [holding, leading]);

  const targets = usePlatformQuery(
    platform.core.connect.targets.list,
    ...(speaks ? [{}] : (["skip"] as const)),
  );

  const listed = targets.status === "success" ? targets.data : null;
  const checkedAt = useCheckedAt(listed, player);

  const online = useMemo(
    () => (listed === null || !speaks ? [] : ownDevices(listed, deviceId, checkedAt)),
    [listed, speaks, deviceId, checkedAt],
  );

  const devices = useStable(online);
  const [reports] = useState(deviceReports);

  useLayoutEffect(() => {
    reports.offer(online);
  }, [reports, online]);

  const [followed, setFollowed] = useState<string | null>(null);
  const remote = here || live ? null : activeDevice(devices, followed);
  const remoteId = remote?.id ?? null;

  if (remoteId !== followed) setFollowed(remoteId);

  // A song the browser would not start without a tap stays, to show "Tap play to start here".
  const yields = pausedHere && !local.autoplayBlocked;

  useEffect(() => {
    if (leading && yieldsTo(yields ? { playing: false } : null, devices)) controller.release();
  }, [leading, yields, devices, controller]);

  return useMemo(
    () => ({
      deviceId,
      leading: (me.status === "success" && !speaks) || leading,
      devices,
      remote,
      here,
      player,
      lead: async () => election.current?.take(),
      playbackOf: reports.playbackOf,
      onPlayback: reports.subscribe,
      serverNow: () => player.serverNow(),
    }),
    [deviceId, devices, remote, here, player, reports, speaks, leading, me.status],
  );
};

/**
 * `devices` as last answered while it holds the same devices, playing the same songs the same way,
 * so a device's report, which moves only its position anchor, never re-renders the player. The
 * position is read through `playbackOf`, and `onPlayback` tells of the move.
 */
const useStable = (devices: ReadonlyArray<Device>): ReadonlyArray<Device> => {
  const key = JSON.stringify(
    devices.map(({ id, name, output, playback }) => [
      id,
      name,
      output,
      playback === null ? null : [playback.trackId, playback.playing, playback.pending],
    ]),
  );

  const [held, setHeld] = useState({ key, devices });

  if (held.key === key) return held.devices;
  setHeld({ key, devices });

  return devices;
};

export { asDeviceId };
