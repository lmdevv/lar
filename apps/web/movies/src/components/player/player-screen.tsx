import { playlistSearch } from "@/lib/catalog";
import { localOnly } from "@lar-media/contracts/cast";
import { creditsStartMs, DRIFT_THRESHOLDS } from "@lar-media/contracts/clock";
import { ViewerAction } from "@lar-media/contracts/diagnostics";
import type { FollowerPlayer } from "@lar-media/contracts/follower";
import type { NegotiateResponse } from "@lar-media/contracts/media-playback";
import type { Following } from "@lar-media/sdk/react/video-playlist";
import { visibleCreditsAt, visibleSegment } from "@lar-media/contracts/segments";
import type { MediaSegment } from "@lar-media/contracts/segments";
import { sessionSkip } from "@lar-media/contracts/session-next";
import {
  SLEEP_FADE_MS,
  formatSleepTimeLeft,
  sleepHoldsAutoplay,
  sleepPausesPlayback,
  sleepTimerRuns,
} from "@lar-media/contracts/sleep-timer";
import { Playback, PlayerDiagnostics, Versions } from "@lar-media/sdk/effect";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { ChapterPopover } from "@lar-media/ui/components/chapter-popover";
import { KeyHint, KeyHintProvider } from "@lar-media/ui/components/key-hint";
import type { KeyHintSpec } from "@lar-media/ui/components/key-hint";
import {
  EpisodesGlyph,
  PlayerButton,
  PlayerControls,
  TracksGlyph,
} from "@lar-media/ui/components/player-controls";
import type { PlayerControlHotkeys } from "@lar-media/ui/components/player-controls";
import { TrackPopover } from "@lar-media/ui/components/track-popover";
import type { TrackOption } from "@lar-media/ui/components/track-popover";
import { fixedValue, useLiveValue } from "@lar-media/ui/lib/live-value";
import type { LiveValue } from "@lar-media/ui/lib/live-value";
import { unlessYielding } from "@lar-media/ui/lib/focus-policy";
import { cn } from "@lar-media/ui/lib/utils";
import { useNavigate } from "@tanstack/react-router";
import { Effect, Fiber, Stream } from "effect";
import {
  ArrowLeftIcon,
  CaptionsIcon,
  CastIcon,
  ChevronLeftIcon,
  ClockIcon,
  SearchIcon,
  GaugeIcon,
  InfoIcon,
  ListVideoIcon,
  MoonIcon,
  PictureInPicture2Icon,
} from "lucide-react";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import type { CastItem } from "@/casting/cast-profile";
import { useAirPlay, useRemotePlayback } from "@/casting/system-targets";
import { useCast, useRemoteState } from "@/casting/use-cast";
import { MemberPlayerMenu } from "./member-player-menu";
import type { PlayerCommands, PlayerTogether } from "@/commands";
import { artworkUrl } from "@/lib/artwork";
import type { EpisodeId, MediaFileId, MediaVersion, PlaybackDetail, TitleId } from "@/lib/catalog";
import { loadQualityChoice, saveQualityChoice } from "@/lib/device-storage";
import { episodeCode } from "@/lib/format";
import { HOTKEYS } from "@/lib/hotkeys";
import { useShortcuts } from "@/lib/use-shortcuts";
import { audioTrackLabel, subtitleTrackLabels } from "@/lib/media-facts";
import { sameRange } from "@/lib/segment-edits";
import { useLatest } from "@/lib/use-latest";
import { volumeIsSettable } from "@/playback/browser-support";
import { PlaybackPhase, StartChoice } from "@/playback/playback-controller";
import type { PlaybackRequest } from "@/playback/playback-controller";
import { PlaybackStop } from "@/playback/playback-policy";
import {
  parseQualityChoice,
  qualityOfSetting,
  qualityOptions,
  qualitySetting,
} from "@/playback/quality";
import type { QualityChoice } from "@/playback/quality";
import { chapterAt, useScrubbing } from "@/playback/scrubbing";
import {
  NORMAL_SPEED,
  SPEED_OPTIONS,
  formatSpeed,
  parsePlaybackSpeed,
  speedButtonLabel,
} from "@/playback/speed";
import { allowsRemotePlayback } from "@/playback/stream-attachment";
import { bindSubtitleTrackModes } from "@/playback/subtitle-cues";
import { DEFAULT_SUBTITLE_STYLE, subtitleStyleAttributes } from "@/playback/subtitle-style";
import { useMediaSession } from "@/playback/use-media-session";
import { usePictureInPicture } from "@/playback/use-picture-in-picture";
import { NO_PROGRESS } from "@/playback/media-progress";
import type { MediaProgress } from "@/playback/media-progress";
import { useMediaProgress, useMediaState, usePlayback } from "@/playback/use-playback";
import { withFacts } from "@/playback/use-version-choice";
import { nameOf, useMe, useScopes } from "@/session/session";
import { itemOf } from "@/together/session";
import { SessionPanel, memberRows } from "@/together/session-panel";
import {
  HostAway,
  SessionChip,
  SessionStopped,
  StartSessionDialog,
  SyncingToSession,
} from "@/together/session-states";
import { useSessionFollow, useSessionPlayer } from "@/together/use-session-player";

import { AUTOPLAY_COUNTDOWN } from "./autoplay";
import { AutoplayNext, CreditsActions } from "./autoplay-next";
import { CastMenu, CastingState } from "./cast-menu";
import { EpisodePicker } from "./episode-picker";
import { LeaveDialog } from "./leave-dialog";
import { PhoneControls, PhoneSessionVideoChrome, TrackPill } from "./phone-player";
import {
  Buffering,
  PlaybackStopped,
  PreparingStream,
  PressPlay,
  ResumePrompt,
  SubtitleBurnErrorNotice,
  SubtitleDelayNotice,
  TryingAnotherWay,
} from "./player-states";
import { useSegmentEditor } from "./segment-editor";
import { SegmentSkip } from "./segment-skip";
import { CustomSleepTimerDialog, SleepTimerMenu, sleepTimerButtonLabel } from "./sleep-timer-menu";
import { SpeedMenu } from "./speed-menu";
import { StillWatchingDialog } from "./still-watching-dialog";
import { StreamInfo } from "./stream-info";
import {
  useControlsVisible,
  useFullscreen,
  useNativeVideoFullscreen,
  usePlayerLayout,
} from "./use-player-frame";
import type { PlayerLayout } from "./use-player-frame";
import { useSeasonEpisodes } from "./use-season-episodes";
import { SubtitleSearch } from "../subtitle-search";
import {
  SubtitleUtilityButton,
  useSubtitleAppearance,
  useTrackDetail,
} from "./subtitle-appearance";
import { SubtitleBurnInControl, subtitleBurnInState } from "./subtitle-burn-in";
import { SubtitleOverlay } from "./subtitle-overlay";
import { formatSubtitleDelay } from "@/playback/subtitle-timing";
import { useSubtitleDelay } from "./use-subtitle-delay";
import type { SleepTimerControl } from "./use-sleep-timer";
import type { StillWatchingControl } from "./use-still-watching";

const BUFFER_TARGET_SECONDS = 4;

const BUFFERING_GRACE_MS = 400;

const KEY_PREVIEW_MS = 1_200;

const VOLUME_STEP = 0.1;

/** Where unmuting a TV from silence goes when nothing was settled on there yet. */
const CAST_UNMUTE_LEVEL = 0.5;

const volumeLevel = (value: number): number =>
  Math.round(Math.min(1, Math.max(0, value)) * 100) / 100;

const OFF = "off";

const TRACKS_LABEL = "Audio, subtitles, and quality";

const PLAYER_CONTROL_HOTKEYS: PlayerControlHotkeys = {
  playPause: {
    hotkey: HOTKEYS["player.toggle"].defaultHotkey,
    alternatives: [HOTKEYS["player.toggle-k"].defaultHotkey],
  },
  back: HOTKEYS["player.back-10"].defaultHotkey,
  forward: HOTKEYS["player.forward-10"].defaultHotkey,
  mute: HOTKEYS["player.mute"].defaultHotkey,
  next: HOTKEYS["player.next-episode"].defaultHotkey,
  room: HOTKEYS["player.watch-together"].defaultHotkey,
  fullscreen: HOTKEYS["player.fullscreen"].defaultHotkey,
};

const playerHint = (
  action: keyof typeof HOTKEYS,
  label: string,
  side: KeyHintSpec["side"],
): KeyHintSpec => ({
  hotkey: HOTKEYS[action].defaultHotkey,
  label,
  side,
  className: "dark",
});

const HINTS = {
  back: playerHint("player.exit", "Back to details", "bottom"),
  subtitles: playerHint("player.subtitles", "Audio & subtitles", "top"),
  episodes: playerHint("player.episodes", "Episodes", "top"),
  chapters: playerHint("player.chapters", "Chapters", "top"),
  speed: playerHint("player.speed", "Playback speed", "top"),
  editSegments: playerHint("player.edit-segments", "Edit segments", "bottom"),
  cast: playerHint("player.cast", "Cast", "bottom"),
  watchOnTv: playerHint("player.cast", "Watch on TV", "bottom"),
  sleepTimer: playerHint("player.skip-or-sleep", "Sleep timer", "bottom"),
  pip: playerHint("player.picture-in-picture", "Picture in picture", "bottom"),
  streamInfo: playerHint("player.stream-info", "Stream info", "bottom"),
} as const;

type PlayerPopover = "tracks" | "episodes" | "chapters" | "speed" | "cast";

interface OpenPopoverState {
  readonly kind: PlayerPopover;
  readonly layout: PlayerLayout;
}

interface EditingState {
  readonly open: boolean;
  readonly keyboard: boolean;
}

interface DesktopMenuOptions {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly hint: KeyHintSpec;
}

const playerShortcut = (action: keyof typeof HOTKEYS, handler: (event: KeyboardEvent) => void) => ({
  hotkey: HOTKEYS[action],
  callback: unlessYielding(handler),
});

const EDITING_CLOSED: EditingState = { open: false, keyboard: false };

const NO_VERSIONS: ReadonlyArray<MediaVersion> = [];

const STARTING = PlaybackPhase.Starting();

const NO_SEGMENTS: ReadonlyArray<MediaSegment> = [];

/** What the player was asked to play. */
export interface PlayerScreenProps {
  /** Undefined outside playlists. Null at the end or when the list becomes unavailable. */
  readonly playlistNext?: Following | "loading" | null;
  readonly titleId: TitleId;
  readonly episodeId: EpisodeId | undefined;
  /** The version to play; the one the server picks for this browser when undefined. */
  readonly version: MediaFileId | undefined;
  /** `0` starts at the beginning; `resume` resumes without asking. */
  readonly start: "0" | "resume" | undefined;
  /** Only the next episode launched from this watch page continues a binge. */
  readonly continuing?: boolean;
  readonly onContinueTo?: (episode: EpisodeId | null) => void;
  readonly guest?: {
    readonly tvRequested: boolean;
    readonly requestTv: () => void;
    readonly detail: PlaybackDetail;
    readonly onBack: () => void;
  };
  /** The page's sleep timer, which outlives this episode's player. */
  readonly sleepTimer: SleepTimerControl;
  /** The page's count of autoplay's jumps since the viewer's last input, kept across players. */
  readonly stillWatching: StillWatchingControl;
}

const startChoice = (start: PlayerScreenProps["start"]): StartChoice => {
  if (start === "0") return StartChoice.Beginning();

  return start === "resume" ? StartChoice.Resume() : StartChoice.Ask();
};

const useSettled = (value: boolean, ms: number): boolean => {
  const [settled, setSettled] = useState(false);

  if (!value && settled) setSettled(false);

  useEffect(() => {
    if (!value) return undefined;

    const timer = setTimeout(() => setSettled(true), ms);

    return () => clearTimeout(timer);
  }, [value, ms]);

  return value && settled;
};

/** The buffering state, filling as the buffer ahead grows. */
function BufferingAhead({ bufferedAhead }: { readonly bufferedAhead: LiveValue<number> }) {
  const fraction = useLiveValue(bufferedAhead, (seconds) => seconds / BUFFER_TARGET_SECONDS);

  return <Buffering fraction={fraction} />;
}

/** Syncing to the session, filling as the buffer ahead grows once the stream plays. */
function SyncingAhead({
  bufferedAhead,
  playing,
  ...props
}: Omit<React.ComponentProps<typeof SyncingToSession>, "progress"> & {
  readonly bufferedAhead: LiveValue<number>;
  readonly playing: boolean;
}) {
  const progress = useLiveValue(bufferedAhead, (seconds) =>
    playing ? Math.min(1, seconds / BUFFER_TARGET_SECONDS) : 0.2,
  );

  return <SyncingToSession {...props} progress={progress} />;
}

/** The player screen. */
export function PlayerScreen({
  playlistNext,
  titleId,
  episodeId,
  version,
  start,
  guest,
  continuing,
  onContinueTo,
  sleepTimer,
  stillWatching,
}: PlayerScreenProps) {
  const platform = usePlatform();
  const me = useMe();
  const scopes = useScopes();
  const navigate = useNavigate();
  const layout = usePlayerLayout(guest === undefined ? "member" : "guest");
  const [frame, setFrame] = useState<HTMLDivElement | null>(null);
  const [overlays, setOverlays] = useState<HTMLDivElement | null>(null);
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const [skipButton, setSkipButton] = useState<HTMLButtonElement | null>(null);
  const [undoButton, setUndoButton] = useState<HTMLButtonElement | null>(null);
  const [controlsTop, setControlsTop] = useState<HTMLDivElement | null>(null);

  const title = usePlatformQuery(
    platform.movies.titles.get,
    ...(guest === undefined ? [{ titleId }] : (["skip"] as const)),
  );

  const detail = guest?.detail ?? (title.status === "success" ? title.data : null);

  const [menu, setMenu] = useState(false);
  const [info, setInfo] = useState(false);
  const [openPopover, setOpenPopover] = useState<OpenPopoverState | null>(null);
  const [volumeOpen, setVolumeOpen] = useState(false);
  const [sleepOpen, setSleepOpen] = useState(false);
  const [customSleepOpen, setCustomSleepOpen] = useState(false);
  const [editingState, setEditingState] = useState<EditingState>(EDITING_CLOSED);
  const editing = editingState.open;
  const [creditsDismissed, setCreditsDismissed] = useState(false);

  const [countdown, setCountdown] = useState<number | null>(null);
  const [scrub, setScrub] = useState<number | null>(null);
  const [keyPreview, setKeyPreview] = useState<number | null>(null);
  const [menuQuery, setMenuQuery] = useState("");

  const [leaving, setLeaving] = useState<{ readonly resume: boolean } | null>(null);
  const focusBeforeLeaving = useRef<HTMLElement | null>(null);

  const canSetVolume = useMemo(() => volumeIsSettable(), []);

  const versionList = usePlatformQuery(
    platform.movies.titles.versions,
    ...(guest !== undefined
      ? (["skip"] as const)
      : [episodeId === undefined ? { titleId } : { titleId, episodeId }]),
  );

  const versions =
    guest?.detail.versions ?? (versionList.status === "success" ? versionList.data : NO_VERSIONS);

  const versionFacts = useMemo(() => withFacts(versions), [versions]);

  const settings = usePlatformQuery(
    platform.core.settings.get,
    ...(guest === undefined ? [] : (["skip"] as const)),
  );

  const deviceQuality =
    settings.status === "success" ? (settings.data.device?.streamQuality ?? null) : null;

  const userSettings = settings.status === "success" ? settings.data.user : null;

  // The person's synced playback settings; defaults stand while they load or when they fail to.
  const autoplay = userSettings?.autoplay ?? true;
  const audioLanguage = userSettings?.audioLanguage ?? null;
  const subtitleLanguage = userSettings?.subtitleLanguage ?? null;

  const watching = useMemo(() => ({ titleId, episodeId: episodeId ?? null }), [titleId, episodeId]);
  const playerNow = useRef<FollowerPlayer | null>(null);

  // An extra also uses the version search parameter, but has no item on a group clock.
  const participates =
    guest === undefined && (version === undefined || versions.some((file) => file.id === version));

  const together = useSessionPlayer(watching, playerNow, participates);
  const inSession = together.session !== null;
  const inSessionNow = useLatest(inSession);
  const sessionStart = together.startAt;

  const buildRequest = (): PlaybackRequest => ({
    guest: guest !== undefined,
    titleId,
    episodeId: episodeId ?? null,
    fileId: inSession ? null : (version ?? null),
    start: inSession
      ? StartChoice.At({
          positionMs: () => sessionStart().positionMs,
          play: () => sessionStart().play,
        })
      : startChoice(start),
    quality: deviceQuality === null ? loadQualityChoice() : qualityOfSetting(deviceQuality),
    session: () => inSessionNow.current,
    preferences: { audioLanguage, subtitleLanguage },
  });

  // Wait once for saved quality and for an explicit file's session eligibility. A later
  // refresh of either query must not restart playback.
  const [settled, setSettled] = useState(false);

  const ready =
    settings.status !== "loading" && (version === undefined || versionList.status !== "loading");

  if (!settled && (guest !== undefined || ready)) setSettled(true);

  const handle = usePlayback(
    video,
    settled && together.mode !== "loading" ? buildRequest : null,
    `${titleId}:${episodeId ?? ""}`,
  );

  const controller = handle?.controller ?? null;
  const snapshot = handle?.snapshot ?? null;
  const phase = snapshot?.phase ?? STARTING;
  const isPlaying = PlaybackPhase.$is("Playing")(phase);
  const player = controller?.player ?? null;
  const output = controller?.output ?? null;

  useEffect(() => {
    playerNow.current = output;
  }, [output]);
  const localMedia = useMediaState(video, player);
  const localProgress = useMediaProgress(video, player);
  const stream = snapshot?.stream ?? null;
  // What plays now, here or on a device the start was handed to: what stream info describes.
  const playing = snapshot?.playing ?? null;
  const started = snapshot?.started ?? null;
  const coreStart = snapshot?.coreStart ?? null;
  const episode = coreStart?.episode ?? null;
  const titleName = coreStart?.file.extraTitle ?? detail?.name ?? "";
  const fileId = coreStart?.file.id;

  const liveSegments = usePlatformQuery(
    platform.movies.segments.get,
    ...(guest !== undefined || fileId === undefined ? (["skip"] as const) : [{ fileId }]),
  );

  const markers =
    liveSegments.status === "success" && liveSegments.data.fileId === fileId
      ? liveSegments.data
      : null;

  const segments = markers?.segments ?? coreStart?.file.segments ?? NO_SEGMENTS;
  const canEdit = layout === "desktop" && markers?.canEdit === true && !inSession && isPlaying;

  if (!canEdit && editing) setEditingState(EDITING_CLOSED);

  const artworkKey = episode?.still ?? detail?.artwork.poster ?? null;
  const pip = usePictureInPicture(video);

  const castItem = useMemo(
    (): CastItem | null =>
      started === null
        ? null
        : {
            title: episode?.name ?? titleName,
            episode:
              episode === null
                ? null
                : {
                    seriesTitle: titleName,
                    season: episode.seasonNumber,
                    episode: episode.episodeNumber,
                  },
            imageUrl: artworkUrl(artworkKey, "poster") ?? null,
          },
    [started, episode, titleName, artworkKey],
  );

  const chromecast = useCast(controller, isPlaying, castItem, guest?.tvRequested ?? true);
  const casting = chromecast.playback;
  const remote = useRemoteState(casting);

  const nativeVideo = allowsRemotePlayback(stream, guest !== undefined) ? video : null;
  const airplay = useAirPlay(nativeVideo);
  const remotePlayback = useRemotePlayback(nativeVideo);

  const tv =
    guest === undefined
      ? null
      : casting !== null
        ? { name: casting.deviceName, action: "Stop casting", choose: chromecast.disconnect }
        : airplay?.active === true
          ? { name: "AirPlay", action: "Change device", choose: airplay.choose }
          : remotePlayback?.active === true
            ? { name: "another device", action: "Change device", choose: remotePlayback.choose }
            : null;

  const media = remote === null ? localMedia : { ...localMedia, ...remote };

  const progress = useMemo(
    (): MediaProgress =>
      casting === null
        ? localProgress
        : { position: casting.player.position, bufferedAhead: NO_PROGRESS.bufferedAhead },
    [casting, localProgress],
  );

  const duration = stream?.durationSeconds ?? (started?.file.probe.durationMs ?? 0) / 1000;

  const position = useMemo(
    () => (scrub === null ? progress.position : fixedValue(scrub)),
    [scrub, progress.position],
  );

  const heading =
    episode === null ? titleName : `${titleName} ${episodeCode(episode)} ${episode.name}`;

  const next = usePlatformQuery(
    platform.movies.titles.nextEpisode,
    ...(episode === null || guest !== undefined
      ? (["skip"] as const)
      : ([{ episodeId: episode.id }] as const)),
  );

  const nextEpisode = next.status === "success" ? next.data : null;

  const follow = useSessionFollow(together, {
    player: isPlaying ? output : null,
    durationMs: duration > 0 ? duration * 1000 : null,
    segments,
    nextEpisode,
  });

  const sessionMove = follow.move;

  const backToDetails = useCallback(() => {
    if (guest !== undefined) {
      guest.onBack();

      return;
    }

    void navigate({ to: "/title/$titleId", params: { titleId } });
  }, [navigate, titleId, guest]);

  const { toggle: toggleFullscreen, takeEscape } = useFullscreen(frame, video);

  // A group session refuses a play, pause, or seek from someone who may not control it.
  const controls = !inSession || together.mayControl;

  const movePlayhead = useCallback(
    (seconds: number) => {
      if (output === null) return;

      const positionMs = Math.max(0, Math.min(duration, seconds)) * 1000;

      setScrub(null);

      if (inSession) sessionMove({ kind: "seek", positionMs });
      else output.seek(positionMs);
    },
    [output, duration, inSession, sessionMove],
  );

  const seekTo = useCallback(
    (seconds: number) => {
      if (output === null) return;

      const clamped = Math.max(0, Math.min(duration, seconds));

      if (controls) {
        controller?.recordViewerAction(
          PlayerDiagnostics.seekAction(clamped),
          output.positionMs() / 1000,
        );
      }

      movePlayhead(clamped);
    },
    [output, duration, controls, controller, movePlayhead],
  );

  const skip = useCallback(
    (by: number) => {
      if (output !== null) seekTo(output.positionMs() / 1000 + by);
    },
    [output, seekTo],
  );

  const scrubbing = useScrubbing(started);
  const preloadThumbnails = scrubbing.preload;
  const keyPreviewTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const skipByKey = useCallback(
    (by: number) => {
      if (output === null) return;
      const target = Math.max(0, Math.min(duration, output.positionMs() / 1000 + by));

      seekTo(target);
      preloadThumbnails();
      setKeyPreview(target);
      clearTimeout(keyPreviewTimer.current);
      keyPreviewTimer.current = setTimeout(() => setKeyPreview(null), KEY_PREVIEW_MS);
    },
    [output, duration, seekTo, preloadThumbnails],
  );

  useEffect(() => () => clearTimeout(keyPreviewTimer.current), []);

  const currentChapter = useLiveValue(progress.position, (seconds) =>
    chapterAt(scrubbing.chapters, seconds),
  );

  // A TV never needs a gesture.
  const needsGesture = snapshot?.needsGesture === true && casting === null;

  const play = useCallback(() => {
    if (output === null) return;

    if (needsGesture) controller?.resumeWithGesture();
    else if (inSession) sessionMove({ kind: "play" });
    else void output.play().catch(() => undefined);
  }, [output, needsGesture, controller, inSession, sessionMove]);

  const togglePlay = useCallback(() => {
    if (output === null) return;

    const paused = output.isPaused();

    // The controller records a play that needs a gesture itself.
    if (controls && !needsGesture) {
      controller?.recordViewerAction(
        paused ? ViewerAction.cases.Play.make({}) : ViewerAction.cases.Pause.make({ by: "viewer" }),
        output.positionMs() / 1000,
      );
    }

    if (needsGesture || paused) play();
    else if (inSession) sessionMove({ kind: "pause" });
    else output.pause();
  }, [output, needsGesture, play, inSession, sessionMove, controls, controller]);

  // Silence mutes and any other level unmutes, here and on a TV alike, so the mute button and the
  // slider always agree.
  const setVolume = useCallback(
    (value: number) => {
      const level = volumeLevel(value);

      if (casting !== null) {
        casting.player.setVolume(level);

        return;
      }

      if (video === null) return;

      video.volume = level;
      video.muted = level === 0;
    },
    [video, casting],
  );

  // The last level the viewer settled on above silence, here and on each cast, which unmuting from
  // silence there returns to. A drag's passing levels do not count.
  const audibleHere = useRef<number | null>(null);
  const audibleCast = useRef(new WeakMap<object, number>());
  const levelNow = media.volume;

  const remember = useCallback(
    (level: number) => {
      if (casting === null) audibleHere.current = level;
      else audibleCast.current.set(casting, level);
    },
    [casting],
  );

  const remembered = useCallback(
    (): number | null =>
      casting === null ? audibleHere.current : (audibleCast.current.get(casting) ?? null),
    [casting],
  );

  // A change starts from the level now: here only before the first change, since a drag moves it
  // as it goes; on a TV every time, since its remote can change it meanwhile.
  const rememberStart = useCallback(() => {
    if (levelNow > 0 && (casting !== null || audibleHere.current === null)) remember(levelNow);
  }, [levelNow, casting, remember]);

  const commitVolume = useCallback(
    (value: number) => {
      const level = volumeLevel(value);

      rememberStart();

      if (level > 0) remember(level);
      setVolume(level);
    },
    [rememberStart, remember, setVolume],
  );

  // The slider follows the pointer here at once; a TV hears only where it settles.
  const followVolume = useCallback(
    (value: number) => {
      rememberStart();

      if (casting === null) setVolume(value);
    },
    [rememberStart, casting, setVolume],
  );

  const volumeSettable = casting === null ? canSetVolume : (remote?.volumeSettable ?? false);
  const silent = volumeSettable && media.volume === 0;

  const setMuted = useCallback(
    (muted: boolean) => {
      if (!muted && silent) {
        setVolume(remembered() ?? (casting === null ? 1 : CAST_UNMUTE_LEVEL));
      } else if (casting !== null) casting.player.setMuted(muted);
      else if (video !== null) video.muted = muted;
    },
    [video, casting, silent, remembered, setVolume],
  );

  const audioOptions = useMemo(
    (): ReadonlyArray<TrackOption> =>
      (started?.file.probe.audio ?? []).map((track, index) => ({
        id: String(track.index),
        label: audioTrackLabel(track, index),
      })),
    [started],
  );

  const subtitleLabels = useMemo(() => subtitleTrackLabels(stream?.subtitles ?? []), [stream]);

  const subtitleOptions = useMemo(
    (): ReadonlyArray<TrackOption> => [
      { id: OFF, label: "Off" },
      ...(stream?.subtitles ?? []).flatMap((track, index) =>
        track.url !== undefined || track.kind === "bitmap"
          ? [{ id: track.id, label: subtitleLabels[index] ?? track.id }]
          : [],
      ),
    ],
    [stream, subtitleLabels],
  );

  const subtitleId = snapshot?.subtitleId ?? OFF;

  const audioId =
    snapshot?.audioStreamIndex === null || snapshot === null
      ? ""
      : String(snapshot.audioStreamIndex);

  const lastSubtitle = useRef<string | null>(null);

  const selectSubtitle = useCallback(
    (id: string) => {
      if (id !== OFF) lastSubtitle.current = id;
      controller?.selectSubtitle(id === OFF ? null : id);
    },
    [controller],
  );

  const toggleSubtitles = useCallback(() => {
    if (subtitleId !== OFF) {
      lastSubtitle.current = subtitleId;
      selectSubtitle(OFF);

      return;
    }

    const choice = lastSubtitle.current ?? subtitleOptions[1]?.id;

    if (choice !== undefined) selectSubtitle(choice);
  }, [subtitleId, subtitleOptions, selectSubtitle]);

  const selectAudio = useCallback(
    (id: string) => {
      const index = Number(id);

      if (Number.isInteger(index)) controller?.selectAudio(index);
    },
    [controller],
  );

  const qualityId = snapshot?.quality ?? "auto";

  const qualityMenu = useMemo(() => qualityOptions(qualityId, playing), [qualityId, playing]);

  const selectQuality = useCallback(
    (id: string) => {
      const choice = parseQualityChoice(id);

      if (choice === undefined) return;
      controller?.selectQuality(choice);
    },
    [controller],
  );

  const playbackRate = snapshot?.playbackRate ?? NORMAL_SPEED;

  const speedLocked =
    inSession ||
    chromecast.starting ||
    casting !== null ||
    airplay?.active === true ||
    remotePlayback?.active === true;

  const canChangeSpeed = isPlaying && !speedLocked;

  const selectSpeed = useCallback(
    (id: string) => {
      const speed = parsePlaybackSpeed(id);

      if (speed !== undefined) controller?.setPlaybackRate(speed);
    },
    [controller],
  );

  const versionOptions = useMemo(
    (): ReadonlyArray<TrackOption> =>
      coreStart?.file.extraTitle !== undefined ||
      versionFacts.length < 2 ||
      inSession ||
      casting !== null
        ? []
        : versionFacts.map(({ version: candidate, facts }) => ({
            id: candidate.id,
            label: Versions.label(facts),
            detail: Versions.detail(facts),
          })),
    [coreStart?.file.extraTitle, versionFacts, inSession, casting],
  );

  const versionId = coreStart?.file.id ?? "";

  const versionPick = useRef<{
    readonly id: MediaFileId;
    readonly before: NegotiateResponse | null;
  } | null>(null);

  const selectVersion = useCallback(
    (id: string) => {
      const chosen = versions.find((candidate) => candidate.id === id);

      if (chosen === undefined || controller?.selectVersion(chosen.id) !== true) return;
      versionPick.current = { id: chosen.id, before: stream };
    },
    [versions, controller, stream],
  );

  useEffect(() => {
    const pick = versionPick.current;

    if (pick === null || coreStart === null || stream === null || stream === pick.before) return;
    versionPick.current = null;

    if (coreStart.file.id !== pick.id) {
      toast.error("This version couldn't play");

      return;
    }

    if (guest !== undefined) return;

    void navigate({
      to: "/watch/$titleId",
      params: { titleId },
      search: (previous) => ({ ...previous, version: pick.id }),
      replace: true,
    });
  }, [coreStart, stream, navigate, titleId, guest]);

  const loadedQuality = snapshot?.loadedQuality ?? null;

  const keptQuality = useRef<QualityChoice | null>(null);

  useEffect(() => {
    if (loadedQuality === null || loadedQuality === keptQuality.current) return;
    keptQuality.current = loadedQuality;
    saveQualityChoice(loadedQuality);

    const setting = qualitySetting(loadedQuality);

    if (deviceQuality !== null && deviceQuality !== setting) {
      void platform.core.settings.set({ streamQuality: setting }).catch(() => undefined);
    }
  }, [loadedQuality, deviceQuality, platform]);

  const nativeFullscreen = useNativeVideoFullscreen(video);

  const nativeSubtitles =
    pip?.active === true ||
    airplay?.active === true ||
    remotePlayback?.active === true ||
    nativeFullscreen;

  const selectedSubtitleId = snapshot?.subtitleId ?? null;

  const loadedSubtitleBurnIn =
    selectedSubtitleId !== null && playing?.burnedInSubtitle === selectedSubtitleId;

  const shownSubtitle =
    casting === null && !loadedSubtitleBurnIn && subtitleId !== OFF ? subtitleId : null;

  // Keep the selected track hidden in-page so SubtitleOverlay paints it, and hand off to showing
  // only when the video leaves the DOM (PiP, AirPlay, Remote Playback, or Safari native fullscreen).
  useEffect(
    () =>
      video === null ? undefined : bindSubtitleTrackModes(video, shownSubtitle, nativeSubtitles),
    [video, shownSubtitle, nativeSubtitles],
  );

  // Where menus, popovers, and dialogs render: always inside the player, so they show in full
  // screen, where nothing outside the player does, and stay put when full screen ends. Popovers
  // open only from controls, after the layer has mounted.
  const overlayContainer = overlays ?? undefined;

  const activeSubtitleTrack =
    selectedSubtitleId === null
      ? null
      : (stream?.subtitles.find((candidate) => candidate.id === selectedSubtitleId) ?? null);

  const subtitleBurnedIn = (snapshot?.subtitleBurnIn ?? false) || loadedSubtitleBurnIn;

  const burnInState = useMemo(
    () =>
      subtitleBurnInState({
        track: activeSubtitleTrack,
        requested: snapshot?.subtitleBurnIn ?? false,
        loadedBurnedIn: loadedSubtitleBurnIn,
      }),
    [activeSubtitleTrack, snapshot?.subtitleBurnIn, loadedSubtitleBurnIn],
  );

  const subtitleBurnError = snapshot?.subtitleBurnError ?? null;
  const [burnErrorNotice, setBurnErrorNotice] = useState<string | null>(null);
  const shownBurnError = useRef<string | null>(null);

  useEffect(() => {
    if (subtitleBurnError === null) {
      shownBurnError.current = null;
      setBurnErrorNotice(null);

      return undefined;
    }

    if (subtitleBurnError === shownBurnError.current) return undefined;
    shownBurnError.current = subtitleBurnError;
    setBurnErrorNotice(subtitleBurnError);

    const timer = setTimeout(() => {
      setBurnErrorNotice((current) => (current === subtitleBurnError ? null : current));
    }, 4_500);

    return () => clearTimeout(timer);
  }, [subtitleBurnError]);

  const subtitleDelay = useSubtitleDelay({
    controller,
    stream,
    subtitleId: selectedSubtitleId,
    burnedIn: subtitleBurnedIn,
    delayMs: snapshot?.subtitleDelayMs ?? 0,
    casting: casting !== null,
    otherScreen: airplay?.active === true || remotePlayback?.active === true,
    keycaps: layout === "desktop" && tv === null,
    tooltipContainer: overlayContainer,
  });

  const subtitleSearch = useTrackDetail();
  const timingPreview = useTrackDetail();

  const mobileSheet = layout !== "desktop" || tv !== null;
  const sheetPosition = layout === "phone-landscape" ? "right" : "bottom";

  if ((!mobileSheet || !subtitleDelay.timing.adjustable) && timingPreview.open) {
    timingPreview.close();
  }

  const canFindSubtitles =
    markers?.canEdit === true &&
    guest === undefined &&
    coreStart !== null &&
    coreStart.file.extraTitle === undefined &&
    casting === null;

  if (!canFindSubtitles && subtitleSearch.open) subtitleSearch.close();

  const appearance = useSubtitleAppearance({
    saved: userSettings?.subtitleStyle ?? DEFAULT_SUBTITLE_STYLE,
    enabled: userSettings !== null && subtitleDelay.timing.adjustable,
    sheet: mobileSheet,
    tooltipContainer: overlayContainer,
  });

  const closeTrackDetails = (): void => {
    subtitleSearch.close();
    appearance.close();
    timingPreview.close();
  };

  const closePlayerPopovers = (): void => {
    closeTrackDetails();
    setOpenPopover(null);
    setSleepOpen(false);
    setEditingState(EDITING_CLOSED);
  };

  const setEditingOpen = (open: boolean, byKeyboard = false): void => {
    if (open) closePlayerPopovers();
    setEditingState(open ? { open: true, keyboard: byKeyboard } : EDITING_CLOSED);
  };

  const segmentEditor = useSegmentEditor({
    file: canEdit ? markers : null,
    isEpisode: episode !== null,
    position: progress.position,
    seekTo,
    open: editing,
    openedByKeyboard: editingState.keyboard,
    onOpenChange: setEditingOpen,
    takeEscape,
    container: overlayContainer,
    hint: HINTS.editSegments,
  });

  const askToLeave = useCallback(() => {
    const pause = !inSession && output !== null && !output.isPaused();

    if (pause) output.pause();
    focusBeforeLeaving.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setLeaving({ resume: pause });
  }, [output, inSession]);

  const stay = useCallback(() => {
    if (leaving?.resume === true) play();
    setLeaving(null);
  }, [leaving, play]);

  // After a keyboard open, back to where focus was in the player, or to the player itself. The
  // dialog would move focus from the frame, which only script can focus, to its first button, so
  // the frame is focused here. After a pointer open the dialog never calls this.
  const focusAfterLeaving = useCallback((): HTMLElement | false => {
    const previous = focusBeforeLeaving.current;

    if (
      previous !== null &&
      previous !== frame &&
      previous.isConnected &&
      frame?.contains(previous) === true
    )
      return previous;

    frame?.focus({ preventScroll: true });

    return false;
  }, [frame]);

  const credits = creditsStartMs(duration * 1000, segments);
  const creditsReached = useLiveValue(progress.position, (seconds) => seconds * 1000 >= credits);

  const onCredits = useLiveValue(progress.position, (seconds) =>
    visibleCreditsAt(segments, seconds * 1000),
  );

  const inCredits =
    isPlaying &&
    leaving === null &&
    (!media.paused || media.ended) &&
    duration > 0 &&
    (media.ended || creditsReached || onCredits);

  const sleepKey = `${titleId}:${episodeId ?? ""}`;
  const { report: reportToSleepTimer, cancel: cancelSleepTimer } = sleepTimer;
  const playingForSleep = isPlaying && !media.paused;
  const playbackPosition = progress.position;

  // Reports from the position without re-rendering the screen: once a second while the end is
  // further off than the fade, then on every move so the fade starts on time. A change of
  // playing runs the effect again, which reports at once.
  useEffect(() => {
    if (!isPlaying) return undefined;

    let reported: { readonly seconds: number | null } | null = null;

    const report = (): void => {
      const leftMs =
        duration > 0
          ? (Math.max(0, duration - playbackPosition.get()) * 1000) / playbackRate
          : null;

      const seconds = leftMs === null ? null : Math.ceil(leftMs / 1000);
      const nearFade = leftMs !== null && leftMs <= SLEEP_FADE_MS + 1000;

      if (!nearFade && reported !== null && reported.seconds === seconds) return;

      reported = { seconds };
      reportToSleepTimer({ itemKey: sleepKey, leftMs, playing: playingForSleep });
    };

    report();

    return playbackPosition.subscribe(report);
  }, [
    reportToSleepTimer,
    isPlaying,
    sleepKey,
    duration,
    playbackPosition,
    playingForSleep,
    playbackRate,
  ]);

  // A group session plays for everyone, so a timer on one device has no place in it.
  useEffect(() => {
    if (inSession) cancelSleepTimer();
  }, [inSession, cancelSleepTimer]);

  useEffect(() => {
    if (speedLocked) controller?.setPlaybackRate(NORMAL_SPEED, { record: false });
  }, [speedLocked, controller]);

  const sleepPauses = sleepPausesPlayback(sleepTimer.timer);
  const sleepFade = sleepTimer.volume;
  const levelBeforeFade = useRef<number | null>(null);
  const asking = stillWatching.watching.state === "asking";

  // Pauses as the timer runs out, before the effect below puts the volume back, and pauses the
  // next episode too if the timer ran out while it loaded. Asking whether anyone is still watching
  // pauses too.
  useEffect(() => {
    if (!playingForSleep || output === null) return;

    if (sleepPauses) {
      controller?.recordViewerAction(
        ViewerAction.cases.Pause.make({ by: "sleep-timer" }),
        output.positionMs() / 1000,
      );
      output.pause();
    } else if (asking) {
      controller?.recordViewerAction(
        ViewerAction.cases.Pause.make({ by: "still-watching" }),
        output.positionMs() / 1000,
      );
      output.pause();
    }
  }, [sleepPauses, asking, playingForSleep, output, controller]);

  // The fade scales the level the viewer set and puts it back after; a TV keeps its own level.
  useEffect(() => {
    if (video === null) return;

    if (sleepFade < 1 && casting === null) {
      levelBeforeFade.current ??= video.volume;
      video.volume = levelBeforeFade.current * sleepFade;
    } else if (levelBeforeFade.current !== null) {
      video.volume = levelBeforeFade.current;
      levelBeforeFade.current = null;
    }
  }, [video, sleepFade, casting]);

  const playingPlaylist = playlistNext !== undefined && !inSession;

  const upcoming =
    coreStart?.file.extraTitle !== undefined
      ? null
      : !playingPlaylist
        ? nextEpisode
        : playlistNext === "loading"
          ? null
          : playlistNext;

  const showCredits =
    inCredits &&
    undoButton === null &&
    scrub === null &&
    !editing &&
    !creditsDismissed &&
    !inSession &&
    !asking &&
    !sleepHoldsAutoplay(sleepTimer.timer, sleepKey);

  const showNext = showCredits && upcoming !== null;

  const loadingNext = playingPlaylist
    ? playlistNext === "loading"
    : episode !== null && guest === undefined && next.status === "loading";

  const showClose = showCredits && onCredits && upcoming === null && !loadingNext;

  const sessionPlayNow = together.actions.playNow;
  const sessionPlayQueued = together.actions.playQueued;
  const picksForSession = inSession && together.mayControl && together.mayAdd;

  const playEpisode = useCallback(
    (id: EpisodeId) => {
      if (inSession) {
        sessionPlayNow(itemOf({ titleId, episodeId: id }));

        return;
      }

      onContinueTo?.(id === nextEpisode?.id ? id : null);
      void navigate({
        to: "/watch/$titleId",
        params: { titleId },
        search: { episodeId: id, start: "resume" },
      });
    },
    [navigate, titleId, inSession, sessionPlayNow, nextEpisode?.id, onContinueTo],
  );

  const playNext = useCallback(() => {
    if (upcoming === null) return;

    if ("itemId" in upcoming) {
      const target = upcoming.video;

      onContinueTo?.(target.episodeId === nextEpisode?.id ? target.episodeId : null);
      void navigate({
        to: "/watch/$titleId",
        params: { titleId: target.titleId },
        search: playlistSearch(upcoming.itemId, target.episodeId),
        replace: true,
      });
    } else playEpisode(upcoming.id);
  }, [upcoming, playEpisode, navigate, nextEpisode?.id, onContinueTo]);

  const nextSkip = sessionSkip({
    mayControl: together.mayControl,
    mayAdd: together.mayAdd,
    queued: follow.queue.length > 0,
    nextPlayable: nextEpisode?.available === true,
  });

  const sessionNextAction =
    nextSkip === null ? null : { queued: sessionPlayQueued, episode: playNext }[nextSkip];

  const nextLabel = playingPlaylist ? "Next in playlist" : "Next episode";
  const nextAction = inSession ? sessionNextAction : upcoming === null ? null : playNext;

  const pressNext = useMemo(
    () =>
      nextAction === null
        ? null
        : () => {
            controller?.recordViewerAction(
              ViewerAction.cases.Episode.make({ how: "next-button" }),
              output === null ? undefined : output.positionMs() / 1000,
            );
            nextAction();
          },
    [nextAction, controller, output],
  );

  const seasonEpisodes = useSeasonEpisodes(
    coreStart?.titleId ?? titleId,
    guest === undefined ? (episode?.seasonNumber ?? null) : null,
  );

  const previousEpisode = (() => {
    if (seasonEpisodes === null || episode === null) return null;
    const at = seasonEpisodes.findIndex((candidate) => candidate.id === episode.id);

    return at > 0 ? (seasonEpisodes[at - 1] ?? null) : null;
  })();

  const playPrevious = useCallback(() => {
    if (previousEpisode === null) return;

    controller?.recordViewerAction(
      ViewerAction.cases.Episode.make({ how: "previous-button" }),
      output === null ? undefined : output.positionMs() / 1000,
    );
    playEpisode(previousEpisode.id);
  }, [playEpisode, previousEpisode, controller, output]);

  const episodeIdNow = episode?.id ?? null;
  const seasonNow = episode?.seasonNumber ?? null;
  // A guest's page lists a shared show's episodes itself; the player's picker reads the catalog.
  const seasons = guest === undefined && title.status === "success" ? title.data.seasons : null;

  const picking = useMemo(
    () =>
      episodeIdNow === null || seasonNow === null || seasons === null
        ? null
        : {
            seasons,
            current: { id: episodeIdNow, seasonNumber: seasonNow },
            currentSeason: seasonEpisodes,
          },
    [episodeIdNow, seasonNow, seasons, seasonEpisodes],
  );

  const canPick = picking !== null && (!inSession || picksForSession);

  const episodeOptions = useMemo(
    (): ReadonlyArray<TrackOption> =>
      !canPick || seasonEpisodes === null
        ? []
        : seasonEpisodes.flatMap((candidate) =>
            candidate.available
              ? [
                  {
                    id: candidate.id,
                    label: `${String(candidate.episodeNumber)}. ${candidate.name}`,
                  },
                ]
              : [],
          ),
    [canPick, seasonEpisodes],
  );

  const pickEpisodeFromList = useCallback(
    (id: EpisodeId) => {
      if (id !== episode?.id) {
        controller?.recordViewerAction(
          ViewerAction.cases.Episode.make({ how: "list" }),
          output === null ? undefined : output.positionMs() / 1000,
        );
      }

      playEpisode(id);
    },
    [episode?.id, controller, output, playEpisode],
  );

  const selectEpisode = useCallback(
    (id: string) => {
      const chosen = seasonEpisodes?.find((candidate) => candidate.id === id);

      if (chosen !== undefined && chosen.id !== episode?.id) pickEpisodeFromList(chosen.id);
    },
    [seasonEpisodes, episode?.id, pickEpisodeFromList],
  );

  useMediaSession(
    !isPlaying || started === null
      ? null
      : {
          title: episode?.name ?? titleName,
          artist: episode === null ? "" : titleName,
          album: episode === null ? "" : episodeCode(episode),
          artwork: artworkUrl(artworkKey, "poster") ?? null,
          durationSeconds: duration,
          position: progress.position,
          paused: media.paused,
          play: () => {
            if (output?.isPaused() === true) togglePlay();
          },
          pause: () => {
            if (output?.isPaused() === false) togglePlay();
          },
          seekTo,
          previous: previousEpisode === null || inSession ? null : playPrevious,
          next: pressNext,
        },
  );

  const { countdownEnded } = stillWatching;
  const countingDown = showNext && autoplay && (media.ended || creditsReached);

  if (!countingDown && countdown !== null) setCountdown(null);

  const recordCountdownEnd = useEffectEvent(() => {
    controller?.recordViewerAction(
      ViewerAction.cases.Episode.make({ how: "countdown" }),
      output === null ? undefined : output.positionMs() / 1000,
    );
  });

  // Only the countdown's end is autoplay's jump; the card's Play next is the viewer's own input.
  useEffect(() => {
    if (!countingDown) return undefined;

    const fiber = Effect.runFork(
      Stream.runForEach(
        Playback.autoplayCountdown(AUTOPLAY_COUNTDOWN.totalMs, AUTOPLAY_COUNTDOWN.stepMs),
        (left) => Effect.sync(() => setCountdown(left)),
      ).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (countdownEnded()) {
              recordCountdownEnd();
              playNext();
            }
          }),
        ),
      ),
    );

    return () => {
      Effect.runFork(Fiber.interrupt(fiber));
    };
  }, [countingDown, playNext, countdownEnded]);

  const stalled = useSettled(isPlaying && media.buffering, BUFFERING_GRACE_MS);

  const session = together.session;
  const followState = follow.following.state;
  const [panel, setPanel] = useState(true);
  const [closedCard, setClosedCard] = useState<EpisodeId | null>(null);
  const shownCard = follow.nextCard;

  const sessionCard =
    leaving === null && shownCard !== null && shownCard.episode.id !== closedCard
      ? shownCard
      : null;

  const syncing =
    session !== null &&
    (followState === null ||
      followState.offset === null ||
      followState.follow === "blocked" ||
      (session.clock.status === "playing" &&
        (followState.follow === "buffering" ||
          followState.driftMs === null ||
          Math.abs(followState.driftMs) >= DRIFT_THRESHOLDS.seekMs)));

  const selfId = me?.userId ?? null;

  const rows = useMemo(
    () =>
      session === null
        ? []
        : memberRows(session.members, selfId, syncing, followState?.driftMs ?? null),
    [session, selfId, syncing, followState?.driftMs],
  );

  const sessionPaused =
    session !== null && (session.clock.status !== "playing" || together.hostAway);

  const desktop = layout === "desktop" && tv === null;
  const [lastDesktop, setLastDesktop] = useState(desktop);

  if (desktop !== lastDesktop) {
    setLastDesktop(desktop);
    closeTrackDetails();
  }

  const streamInfoAvailable = desktop && playing !== null && started !== null;
  const infoShown = info && streamInfoAvailable;
  const showSleepTimer = isPlaying && !inSession;
  const sleepMenuAvailable = desktop && showSleepTimer;

  if (sleepOpen && !sleepMenuAvailable) setSleepOpen(false);

  const sleepMenuOpen = sleepOpen && sleepMenuAvailable;

  const canStart =
    participates &&
    isPlaying &&
    started !== null &&
    together.mode === "solo" &&
    !together.elsewhere;

  const onRoom =
    session !== null
      ? () => setPanel((open) => !open)
      : canStart
        ? together.actions.start
        : undefined;

  const center = (() => {
    const stopped = PlaybackPhase.$is("Stopped")(phase) ? phase.stop : null;

    if (stopped !== null) {
      const shown = PlaybackStop.$match(stopped, {
        Missing: () => ({
          missing: true,
          title: "We can't find this file",
          description: "The video file was moved, renamed, or its drive is offline.",
          secondary:
            scopes.has("movies:edit") && detail !== null && "libraryId" in detail
              ? {
                  label: "Show missing files",
                  onClick: () =>
                    void navigate({
                      to: "/admin/libraries/$libraryId",
                      params: { libraryId: detail.libraryId },
                    }),
                }
              : undefined,
        }),
        Unsupported: () => ({
          missing: false,
          title: "This can't play here",
          description: "This device can't play the file in any way the server offers.",
          secondary: undefined,
        }),
        Failed: ({ message }) => ({
          missing: false,
          title: "Playback stopped",
          description: message,
          secondary: { label: "Try again", onClick: () => controller?.retry() },
        }),
      });

      return (
        <PlaybackStopped
          missing={shown.missing}
          title={shown.title}
          description={shown.description}
          onBack={backToDetails}
          secondary={shown.secondary}
        />
      );
    }

    if (PlaybackPhase.$is("Choosing")(phase)) {
      return (
        <ResumePrompt
          titleLabel={heading}
          personName={me === null ? "" : nameOf(me)}
          positionMs={phase.resumeAtMs}
          durationMs={started?.file.probe.durationMs ?? 0}
          onResume={() => controller?.choose("resume")}
          onStartOver={() => controller?.choose("beginning")}
        />
      );
    }

    if (PlaybackPhase.$is("Recovering")(phase)) {
      return <TryingAnotherWay positionMs={phase.positionMs} onBack={backToDetails} />;
    }

    if (together.stopped !== null) {
      return (
        <SessionStopped
          title={
            together.stopped.kind === "ended"
              ? `${together.hostName} ended the session`
              : "You're no longer in this session"
          }
          onKeepWatching={together.actions.goSolo}
          onBack={backToDetails}
        />
      );
    }

    if (session !== null && !together.hosting && together.hostAway) {
      return (
        <HostAway
          hostName={together.hostName}
          positionMs={together.positionNow()}
          onKeepWatching={together.actions.goSolo}
          onLeave={() => {
            together.actions.leave();
            backToDetails();
          }}
        />
      );
    }

    if (session !== null && !together.hosting && (!isPlaying || syncing)) {
      const blocked = followState?.follow === "blocked" || snapshot?.needsGesture === true;

      return (
        <SyncingAhead
          hostName={together.hostName}
          targetMs={together.positionNow()}
          bufferedAhead={progress.bufferedAhead}
          playing={isPlaying}
          onJoin={blocked ? () => controller?.resumeWithGesture() : undefined}
        />
      );
    }

    if (!isPlaying) {
      const preparing = PlaybackPhase.$is("Preparing")(phase) ? phase : null;

      return (
        <PreparingStream
          titleLabel={heading}
          startAtMs={preparing?.startAtMs ?? 0}
          progress={preparing?.progress ?? 0.1}
        />
      );
    }

    if (needsGesture) {
      return <PressPlay onPlay={() => controller?.resumeWithGesture()} />;
    }

    if (stalled && tv === null) {
      return <BufferingAhead bufferedAhead={progress.bufferedAhead} />;
    }

    return null;
  })();

  const showChrome =
    isPlaying && (center === null || editing) && !showNext && !showClose && sessionCard === null;

  if (!showChrome && (subtitleSearch.open || appearance.open || timingPreview.open)) {
    closeTrackDetails();
  }

  const pipAvailable = isPlaying && pip !== null && casting === null;

  const castTargets = {
    chromecast: chromecast.available
      ? {
          connecting: chromecast.connecting,
          starting: chromecast.starting,
          deviceName: casting?.deviceName ?? null,
          unreachable: started !== null && localOnly(started.mediaBaseUrl),
          onConnect: chromecast.connect,
          onDisconnect: chromecast.disconnect,
        }
      : null,
    airplay:
      airplay === null || (guest === undefined && !airplay.available)
        ? null
        : {
            active: airplay.active,
            onChoose: airplay.choose,
            openPlayer:
              guest !== undefined && nativeVideo?.webkitEnterFullscreen !== undefined
                ? () => nativeVideo.webkitEnterFullscreen?.()
                : undefined,
          },
    otherDevices:
      chromecast.available ||
      airplay !== null ||
      remotePlayback === null ||
      !remotePlayback.available
        ? null
        : { active: remotePlayback.active, onChoose: remotePlayback.choose },
  };

  const canCast =
    guest !== undefined ||
    castTargets.chromecast !== null ||
    castTargets.airplay !== null ||
    castTargets.otherDevices !== null;

  const popoverAvailable: Record<PlayerPopover, boolean> = {
    tracks: desktop && showChrome,
    episodes: showChrome && canPick,
    chapters: desktop && showChrome && scrubbing.chapters.length > 0,
    speed: desktop && showChrome && canChangeSpeed,
    cast: canCast && isPlaying && tv === null,
  };

  if (
    openPopover !== null &&
    (openPopover.layout !== layout || !popoverAvailable[openPopover.kind])
  ) {
    if (openPopover.kind === "tracks") closeTrackDetails();
    setOpenPopover(null);
  }

  const isPopoverOpen = (kind: PlayerPopover): boolean =>
    openPopover?.kind === kind && openPopover.layout === layout && popoverAvailable[kind];

  const tracksOpen = isPopoverOpen("tracks");
  const episodesShown = isPopoverOpen("episodes");
  const castMenuOpen = isPopoverOpen("cast");

  const setPopoverOpen = (kind: PlayerPopover, open: boolean): void => {
    if (open) {
      if (openPopover?.kind === "tracks" && kind !== "tracks") closeTrackDetails();
      setSleepOpen(false);
      setEditingState(EDITING_CLOSED);
      setOpenPopover({ kind, layout });

      return;
    }

    if (kind === "tracks") closeTrackDetails();
    setOpenPopover((current) => (current?.kind === kind ? null : current));
  };

  const togglePopover = (kind: PlayerPopover): void => {
    if (isPopoverOpen(kind)) setPopoverOpen(kind, false);
    else if (popoverAvailable[kind]) setPopoverOpen(kind, true);
  };

  const setSleepMenuOpen = (open: boolean): void => {
    if (open) closePlayerPopovers();
    setSleepOpen(open);
  };

  const toggleSleepMenu = () => {
    if (sleepMenuOpen) setSleepOpen(false);
    else if (sleepMenuAvailable) setSleepMenuOpen(true);
  };

  const anyPopoverOpen =
    openPopover !== null && openPopover.layout === layout && popoverAvailable[openPopover.kind];

  const hold =
    tv !== null ||
    anyPopoverOpen ||
    chromecast.connecting ||
    chromecast.starting ||
    !isPlaying ||
    media.paused ||
    infoShown ||
    editing ||
    menu ||
    (volumeOpen && volumeSettable) ||
    sleepMenuOpen ||
    customSleepOpen ||
    leaving !== null ||
    showNext ||
    showClose ||
    sessionCard !== null ||
    together.starting !== undefined ||
    scrub !== null;

  const controlsVisible = useControlsVisible(frame, hold);

  useShortcuts([
    {
      hotkey: HOTKEYS["command-menu.toggle"],
      callback: (event) => {
        event.preventDefault();

        if (guest !== undefined) return;

        if (menu) setMenu(false);
        else if (
          leaving === null &&
          !asking &&
          together.starting === undefined &&
          !customSleepOpen
        ) {
          setMenu(true);
        }
      },
    },
    playerShortcut("player.toggle", togglePlay),
    playerShortcut("player.toggle-k", togglePlay),
    playerShortcut("player.back-10", () => skipByKey(-10)),
    playerShortcut("player.forward-10", () => skipByKey(10)),
    playerShortcut("player.back-5", () => skipByKey(-5)),
    playerShortcut("player.forward-5", () => skipByKey(5)),
    playerShortcut("player.volume-up", () => {
      if (volumeSettable) commitVolume(media.volume + VOLUME_STEP);
      else if (media.muted) setMuted(false);
    }),
    playerShortcut("player.volume-down", () => {
      if (volumeSettable) commitVolume(media.volume - VOLUME_STEP);
    }),
    playerShortcut("player.fullscreen", toggleFullscreen),
    playerShortcut("player.mute", () => setMuted(!(media.muted || silent))),
    playerShortcut("player.subtitles", () => {
      if (tracksOpen) setPopoverOpen("tracks", false);
      else if (popoverAvailable.tracks) setPopoverOpen("tracks", true);
      else toggleSubtitles();
    }),
    playerShortcut("player.subtitles-toggle", toggleSubtitles),
    playerShortcut("player.subtitles-earlier", () => subtitleDelay.stepWithNotice(-1)),
    playerShortcut("player.subtitles-later", () => subtitleDelay.stepWithNotice(1)),
    playerShortcut("player.next-episode", () => {
      if (isPlaying) pressNext?.();
    }),
    playerShortcut("player.episodes", () => togglePopover("episodes")),
    playerShortcut("player.chapters", () => togglePopover("chapters")),
    playerShortcut("player.speed", () => togglePopover("speed")),
    playerShortcut("player.watch-together", () => onRoom?.()),
    playerShortcut("player.edit-segments", () => {
      if (editing) setEditingOpen(false);
      else if (canEdit) setEditingOpen(true, true);
    }),
    playerShortcut("player.cast", () => {
      if (castMenuOpen) setPopoverOpen("cast", false);
      else if (popoverAvailable.cast) {
        setPopoverOpen("cast", true);
        guest?.requestTv();
      }
    }),
    playerShortcut("player.skip-or-sleep", () => {
      if (skipButton !== null) skipButton.click();
      else toggleSleepMenu();
    }),
    playerShortcut("player.undo-skip", () => undoButton?.click()),
    playerShortcut("player.sleep-timer", toggleSleepMenu),
    playerShortcut("player.picture-in-picture", () => {
      if (pipAvailable) pip.toggle();
    }),
    playerShortcut("player.stream-info", () => {
      if (infoShown) setInfo(false);
      else if (isPlaying && streamInfoAvailable) setInfo(true);
    }),
    playerShortcut("player.exit", (event) => {
      if (takeEscape(event)) return;

      if (editing) setEditingOpen(false);
      else if (infoShown) setInfo(false);
      else askToLeave();
    }),
  ]);

  const startSession = together.actions.start;
  const copySessionLink = together.actions.copyLink;
  const leaveSession = together.actions.leave;

  const playerTogether = useMemo(
    (): PlayerTogether => ({
      start: canStart ? startSession : null,
      copyLink: inSession ? copySessionLink : null,
      leave: inSession ? leaveSession : null,
      hosting: together.hosting,
    }),
    [canStart, startSession, inSession, copySessionLink, leaveSession, together.hosting],
  );

  const subtitleBurnInCommand = useMemo(
    () =>
      burnInState.kind === "toggle"
        ? {
            burned: burnInState.checked,
            toggle: () => {
              controller?.setSubtitleBurnIn(!burnInState.checked);
            },
          }
        : null,
    [burnInState, controller],
  );

  const commands = useMemo(
    (): PlayerCommands => ({
      playing: !media.paused,
      togglePlay,
      skip,
      toggleFullscreen,
      showStreamInfo: streamInfoAvailable ? () => setInfo(true) : null,
      subtitles: subtitleOptions,
      subtitleId,
      selectSubtitle,
      subtitleBurnIn: subtitleBurnInCommand,
      subtitleDelay: subtitleDelay.timing.adjustable
        ? { delayMs: subtitleDelay.delayMs, step: subtitleDelay.stepWithNotice }
        : null,
      audio: audioOptions,
      audioId,
      selectAudio,
      quality: qualityMenu,
      qualityId,
      selectQuality,
      speed: canChangeSpeed ? SPEED_OPTIONS : [],
      speedId: String(playbackRate),
      selectSpeed,
      versions: versionOptions,
      versionId,
      selectVersion,
      nextLabel,
      nextEpisode: pressNext,
      episodes: episodeOptions,
      episodeId: episode?.id ?? "",
      selectEpisode,
      together: playerTogether,
    }),
    [
      media.paused,
      togglePlay,
      skip,
      toggleFullscreen,
      subtitleOptions,
      subtitleId,
      selectSubtitle,
      subtitleBurnInCommand,
      subtitleDelay.timing.adjustable,
      subtitleDelay.delayMs,
      subtitleDelay.stepWithNotice,
      audioOptions,
      audioId,
      selectAudio,
      qualityMenu,
      qualityId,
      selectQuality,
      canChangeSpeed,
      playbackRate,
      selectSpeed,
      versionOptions,
      versionId,
      selectVersion,
      pressNext,
      nextLabel,
      episodeOptions,
      episode?.id,
      selectEpisode,
      streamInfoAvailable,
      playerTogether,
    ],
  );

  const backdrop = artworkUrl(detail?.artwork.backdrop ?? null, "backdrop");

  const popoverOptions = (kind: PlayerPopover, hint: KeyHintSpec): DesktopMenuOptions => ({
    open: isPopoverOpen(kind),
    onOpenChange: (open) => setPopoverOpen(kind, open),
    hint,
  });

  const mobileSubtitleFooter =
    burnInState.kind === "hidden" && !canFindSubtitles && subtitleBurnError === null ? null : (
      <div className="flex flex-col gap-2">
        {burnInState.kind === "hidden" && !canFindSubtitles ? null : (
          <div className="flex items-center gap-1.5">
            <SubtitleBurnInControl
              variant="chip"
              state={burnInState}
              onToggle={(burn) => {
                controller?.setSubtitleBurnIn(burn);
              }}
            />
            {appearance.chipTrigger}
            {subtitleDelay.timing.adjustable ? (
              <button
                ref={timingPreview.navigation.ref}
                type="button"
                aria-label={`Subtitle timing, ${formatSubtitleDelay(subtitleDelay.delayMs)} s`}
                onClick={timingPreview.navigation.onClick}
                className="flex h-8.5 min-w-0 flex-1 cursor-pointer items-center justify-center gap-1.5 overflow-hidden rounded-control border border-hairline bg-text/6 px-2 font-mono text-caption/caption font-semibold whitespace-nowrap text-text tabular-nums transition-colors hover:bg-text/12 [&_svg]:size-3.5"
              >
                <ClockIcon strokeWidth={1.75} aria-hidden className="shrink-0" />
                <span className="truncate">{formatSubtitleDelay(subtitleDelay.delayMs)}s</span>
              </button>
            ) : null}
            {canFindSubtitles ? (
              <button
                ref={subtitleSearch.navigation.ref}
                type="button"
                aria-label="Find subtitles"
                onClick={subtitleSearch.navigation.onClick}
                className={cn(
                  "flex h-8.5 min-w-0 cursor-pointer items-center justify-center gap-1.5 overflow-hidden rounded-control border border-hairline bg-text/6 px-2.5 font-sans text-caption/caption font-semibold whitespace-nowrap text-text transition-colors hover:bg-text/12 [&_svg]:size-3.5",
                  burnInState.kind === "required" ? "shrink-0" : "flex-1",
                )}
              >
                <SearchIcon strokeWidth={1.75} aria-hidden className="shrink-0" />
                <span className="truncate">
                  {burnInState.kind === "hidden" ? "Find subtitles" : "Find"}
                </span>
              </button>
            ) : null}
          </div>
        )}
        {subtitleBurnError === null ? null : (
          <p className="font-sans text-caption/caption text-danger">{subtitleBurnError}</p>
        )}
      </div>
    );

  const mobileTimingBar =
    mobileSheet && timingPreview.open && subtitleDelay.timing.adjustable ? (
      <div className="flex items-center justify-between gap-2 px-3 py-2.5">
        {subtitleDelay.control}
        <button
          ref={timingPreview.navigation.ref}
          type="button"
          onClick={timingPreview.navigation.onClick}
          className="h-8 shrink-0 cursor-pointer rounded-control bg-accent px-3 font-sans text-label/label font-semibold text-on-accent transition-colors hover:bg-accent-pressed"
        >
          Done
        </button>
      </div>
    ) : null;

  const tracks = (
    trigger: React.ReactElement,
    options?: Partial<DesktopMenuOptions> & { readonly defaultTab?: string | undefined },
  ) => (
    <TrackPopover
      trigger={trigger}
      container={overlayContainer}
      open={options?.open}
      onOpenChange={options?.onOpenChange}
      hint={options?.hint}
      sheet={mobileSheet}
      sheetPosition={sheetPosition}
      defaultTab={options?.defaultTab}
      footerTab={mobileSheet ? "subtitles" : undefined}
      previewDetail={mobileSheet && appearance.open}
      floatingDetail={mobileTimingBar}
      label={TRACKS_LABEL}
      detail={
        canFindSubtitles && subtitleSearch.open ? (
          <div
            className={cn(
              "flex flex-col gap-3 overflow-hidden bg-surface-raised p-4 text-text",
              mobileSheet
                ? "min-h-0 flex-1"
                : "max-h-[min(var(--available-height),var(--spacing-track-panel))] w-105 max-w-(--available-width) rounded-control border border-hairline",
            )}
          >
            <button
              type="button"
              aria-label="Back to tracks"
              className="flex w-fit shrink-0 cursor-pointer items-center gap-1.5 text-body/label font-semibold text-text hover:text-text-muted"
              {...subtitleSearch.navigation}
            >
              <ChevronLeftIcon className="size-4" aria-hidden /> Find subtitles
            </button>
            <SubtitleSearch
              key={coreStart.file.id}
              fileId={coreStart.file.id}
              compact
              onChange={(change) => {
                controller?.updateSubtitle(change);

                if ("track" in change) subtitleSearch.close();
              }}
            />
          </div>
        ) : (
          appearance.panel
        )
      }
      footer={
        mobileSheet ? (
          mobileSubtitleFooter
        ) : (
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="inline-flex shrink-0 items-center gap-1.5 text-caption/caption font-semibold tracking-caps text-text-muted uppercase">
                  <CaptionsIcon className="size-3.5" strokeWidth={1.75} aria-hidden />
                  Subtitles
                </span>
                <span aria-hidden className="h-3.5 w-px shrink-0 bg-hairline" />
                {subtitleDelay.control}
              </div>
              {appearance.trigger !== null || burnInState.kind !== "hidden" || canFindSubtitles ? (
                <div className="flex items-center gap-1">
                  {appearance.trigger}
                  <SubtitleBurnInControl
                    state={burnInState}
                    tooltipContainer={overlayContainer}
                    onToggle={(burn) => {
                      controller?.setSubtitleBurnIn(burn);
                    }}
                  />
                  {canFindSubtitles ? (
                    <SubtitleUtilityButton
                      label="Find subtitles"
                      tooltip="Find subtitles"
                      tooltipContainer={overlayContainer}
                      tooltipDisabled={subtitleSearch.open}
                      buttonRef={subtitleSearch.navigation.ref}
                      onClick={subtitleSearch.navigation.onClick}
                    >
                      <SearchIcon strokeWidth={1.75} aria-hidden />
                    </SubtitleUtilityButton>
                  ) : null}
                </div>
              ) : null}
            </div>
            {subtitleBurnError === null ? null : (
              <p className="font-sans text-caption/caption text-danger">{subtitleBurnError}</p>
            )}
          </div>
        )
      }
      onClose={closeTrackDetails}
      choices={[
        ...(versionOptions.length === 0
          ? []
          : [
              {
                id: "version",
                label: "Version",
                options: versionOptions,
                value: versionId,
                onValueChange: selectVersion,
              },
            ]),
        {
          id: "audio",
          label: "Audio",
          options: audioOptions,
          value: audioId,
          onValueChange: selectAudio,
        },
        {
          id: "subtitles",
          label: "Subtitles",
          options: subtitleOptions,
          value: subtitleId,
          onValueChange: selectSubtitle,
        },
        {
          id: "quality",
          label: "Quality",
          options: qualityMenu,
          value: qualityId,
          onValueChange: selectQuality,
        },
      ]}
    />
  );

  const chapterMenu = (trigger: React.ReactElement, options?: DesktopMenuOptions) => (
    <ChapterPopover
      trigger={trigger}
      container={overlayContainer}
      open={options?.open}
      onOpenChange={options?.onOpenChange}
      hint={options?.hint}
      chapters={scrubbing.chapters}
      currentId={currentChapter?.id ?? null}
      onSelect={(chapter) => seekTo(chapter.startSeconds)}
    />
  );

  const episodePicker = (trigger: React.ReactElement, hint?: KeyHintSpec) =>
    picking === null || !canPick ? null : (
      <EpisodePicker
        trigger={trigger}
        container={overlayContainer}
        hint={hint}
        open={episodesShown}
        onOpenChange={(open) => setPopoverOpen("episodes", open)}
        titleId={titleId}
        seasons={picking.seasons}
        current={picking.current}
        currentSeason={picking.currentSeason}
        onPlay={pickEpisodeFromList}
      />
    );

  const castMenu = (trigger: React.ReactElement, hint?: KeyHintSpec) => (
    <CastMenu
      trigger={trigger}
      open={castMenuOpen}
      onOpenChange={(open) => {
        setPopoverOpen("cast", open);

        if (open) guest?.requestTv();
      }}
      container={overlayContainer}
      hint={hint}
      {...castTargets}
    />
  );

  const sleepTimeLeft = sleepTimer.leftMs === null ? null : formatSleepTimeLeft(sleepTimer.leftMs);

  const sleepMenu = (trigger: React.ReactElement, options?: DesktopMenuOptions) => (
    <SleepTimerMenu
      trigger={trigger}
      container={overlayContainer}
      open={options?.open}
      onOpenChange={options?.onOpenChange}
      hint={options?.hint}
      timeLeft={sleepTimeLeft}
      itemKey={episodeId === undefined ? null : sleepKey}
      onChoose={(choice) => {
        controller?.recordViewerAction(
          PlayerDiagnostics.sleepTimerAction(choice),
          output === null ? undefined : output.positionMs() / 1000,
        );
        sleepTimer.set(choice);
      }}
      onCustom={() => setCustomSleepOpen(true)}
      onCancel={
        sleepTimerRuns(sleepTimer.timer)
          ? () => {
              controller?.recordViewerAction(
                PlayerDiagnostics.sleepTimerAction(null),
                output === null ? undefined : output.positionMs() / 1000,
              );
              cancelSleepTimer();
            }
          : null
      }
    />
  );

  const speedMenu = (trigger: React.ReactElement, options?: DesktopMenuOptions) => (
    <SpeedMenu
      trigger={trigger}
      container={overlayContainer}
      open={options?.open}
      onOpenChange={options?.onOpenChange}
      hint={options?.hint}
      rate={playbackRate}
      onSelect={(speed) => controller?.setPlaybackRate(speed)}
    />
  );

  const scrubSegments = segments
    .filter(
      (segment) =>
        visibleSegment(segment) &&
        (segmentEditor.activeSegment === null || !sameRange(segment, segmentEditor.activeSegment)),
    )
    .map(({ startMs, endMs, kind }) => ({ startMs, endMs, kind }));

  const scrubProps = {
    describe: scrubbing.describe,
    chapters: scrubbing.chapterStarts,
    segments: scrubSegments,
    trim: segmentEditor.trim,
    preview: keyPreview,
    onPreviewStart: scrubbing.preload,
  };

  // Undo remains available while the skipped-to frame buffers.
  const bufferingSolo =
    stalled && !inSession && together.stopped === null && !showNext && !showClose;

  const portraitSession = layout === "phone-portrait" && session !== null;

  if (portraitSession && (subtitleSearch.open || appearance.open || timingPreview.open)) {
    closeTrackDetails();
  }

  const sidePanel = layout === "desktop" && session !== null && panel;

  const locked =
    session !== null && !together.mayControl
      ? `Only ${together.hostName} can pause or seek`
      : undefined;

  const videoElement = (
    <video
      ref={setVideo}
      data-testid="player-video"
      {...subtitleStyleAttributes(appearance.style)}
      crossOrigin="anonymous"
      playsInline
      poster={backdrop}
      className="size-full bg-dark-bg object-contain"
      onClick={layout === "desktop" ? togglePlay : undefined}
    >
      {(stream?.subtitles ?? []).flatMap((track, index) =>
        track.url === undefined ||
        Playback.needsSubtitleBurnIn(track) ||
        stream?.burnedInSubtitle === track.id
          ? []
          : [
              <track
                key={`${track.id}:${track.url}`}
                id={track.id}
                kind={track.hearingImpaired ? "captions" : "subtitles"}
                src={track.url}
                label={subtitleLabels[index] ?? track.id}
                {...(track.language === undefined ? {} : { srcLang: track.language })}
              />,
            ],
      )}
    </video>
  );

  const desktopControls = (
    <KeyHintProvider>
      <header
        className={cn(
          "on-media absolute inset-x-0 top-0 flex h-35 items-start justify-between bg-linear-to-b from-dark-bg/60 to-transparent px-10 py-8 transition-opacity duration-300",
          !controlsVisible &&
            !PlaybackPhase.$is("Choosing")(phase) &&
            "pointer-events-none opacity-0",
        )}
      >
        <div className="flex items-center gap-5">
          <KeyHint {...HINTS.back} container={overlayContainer}>
            <PlayerButton
              aria-label="Back to details"
              onClick={backToDetails}
              className="[&_svg]:size-7"
            >
              <ArrowLeftIcon strokeWidth={1.75} aria-hidden />
            </PlayerButton>
          </KeyHint>
          {session === null ? null : (
            <SessionChip paused={sessionPaused} watching={session.members.length} />
          )}
        </div>
        <div className="flex items-center gap-6">
          {segmentEditor.desktopStatus}
          {segmentEditor.trigger}
          {showSleepTimer
            ? sleepMenu(
                <PlayerButton
                  aria-label={sleepTimerButtonLabel(sleepTimeLeft)}
                  active={sleepTimerRuns(sleepTimer.timer)}
                >
                  <MoonIcon strokeWidth={1.75} aria-hidden />
                  {sleepTimeLeft === null ? null : (
                    <span className="relative font-sans text-label/label font-semibold tabular-nums">
                      {sleepTimeLeft}
                    </span>
                  )}
                </PlayerButton>,
                {
                  open: sleepMenuOpen,
                  onOpenChange: setSleepMenuOpen,
                  hint:
                    skipButton === null
                      ? HINTS.sleepTimer
                      : {
                          ...HINTS.sleepTimer,
                          hotkey: HOTKEYS["player.sleep-timer"].defaultHotkey,
                        },
                },
              )
            : null}
          {isPlaying && pip !== null && casting === null ? (
            <KeyHint {...HINTS.pip} container={overlayContainer}>
              <PlayerButton
                aria-label="Picture in picture"
                aria-pressed={pip.active}
                active={pip.active}
                onClick={pip.toggle}
              >
                <PictureInPicture2Icon strokeWidth={1.75} aria-hidden />
              </PlayerButton>
            </KeyHint>
          ) : null}
          {isPlaying && canCast
            ? castMenu(
                <PlayerButton
                  aria-label={guest === undefined ? "Cast" : "Watch on TV"}
                  active={casting !== null}
                >
                  <CastIcon strokeWidth={1.75} aria-hidden />
                  {guest === undefined ? null : "Watch on TV"}
                </PlayerButton>,
                guest === undefined ? HINTS.cast : HINTS.watchOnTv,
              )
            : null}
          {isPlaying && playing !== null && started !== null ? (
            <KeyHint {...HINTS.streamInfo} container={overlayContainer} disabled={infoShown}>
              <PlayerButton
                aria-label="Stream info"
                aria-pressed={infoShown}
                active={infoShown}
                onClick={() => setInfo((open) => !open)}
              >
                <InfoIcon strokeWidth={1.75} aria-hidden />
              </PlayerButton>
            </KeyHint>
          ) : null}
        </div>
      </header>
      {infoShown ? (
        <StreamInfo
          file={started.file}
          stream={playing}
          bufferedAhead={progress.bufferedAhead}
          onClose={() => setInfo(false)}
          className="absolute top-21 right-10"
        />
      ) : null}
      {showChrome ? (
        <>
          <PlayerControls
            className={cn(
              "absolute inset-x-0 bottom-0 transition-opacity duration-300",
              !controlsVisible && "pointer-events-none opacity-0",
            )}
            title={heading}
            playing={!media.paused}
            position={position}
            duration={duration}
            muted={media.muted}
            volume={volumeSettable ? media.volume : null}
            hotkeys={PLAYER_CONTROL_HOTKEYS}
            tooltipContainer={overlayContainer}
            tracks={tracks(
              <PlayerButton aria-label={TRACKS_LABEL}>
                <TracksGlyph />
              </PlayerButton>,
              popoverOptions("tracks", HINTS.subtitles),
            )}
            speed={
              canChangeSpeed
                ? speedMenu(
                    <PlayerButton
                      aria-label={speedButtonLabel(playbackRate)}
                      active={playbackRate !== NORMAL_SPEED}
                    >
                      <GaugeIcon strokeWidth={1.75} aria-hidden />
                      {playbackRate === NORMAL_SPEED ? null : (
                        <span className="relative font-sans text-label/label font-semibold tabular-nums">
                          {formatSpeed(playbackRate)}
                        </span>
                      )}
                    </PlayerButton>,
                    popoverOptions("speed", HINTS.speed),
                  )
                : undefined
            }
            episodes={episodePicker(
              <PlayerButton aria-label="Episodes">
                <EpisodesGlyph />
              </PlayerButton>,
              HINTS.episodes,
            )}
            chapterList={
              scrubbing.chapters.length === 0
                ? undefined
                : chapterMenu(
                    <PlayerButton aria-label="Chapters">
                      <ListVideoIcon strokeWidth={1.75} aria-hidden />
                    </PlayerButton>,
                    popoverOptions("chapters", HINTS.chapters),
                  )
            }
            scrub={scrubProps}
            locked={locked}
            roomActive={sidePanel}
            onRoom={onRoom}
            onPlayPause={togglePlay}
            onSeek={(seconds) => setScrub(seconds)}
            onSeekCommit={seekTo}
            onMuteChange={setMuted}
            onVolumeChange={followVolume}
            onVolumeCommit={commitVolume}
            onVolumeOpenChange={setVolumeOpen}
            nextLabel={nextLabel}
            onNext={pressNext ?? undefined}
            onFullscreen={toggleFullscreen}
            topRowRef={setControlsTop}
          />
          {segmentEditor.desktopBar}
        </>
      ) : null}
    </KeyHintProvider>
  );

  const mobileLivePreview = mobileSheet && tv === null && (timingPreview.open || appearance.open);

  const phoneControls = showChrome ? (
    <div
      className={cn(
        "transition-opacity duration-300",
        (!controlsVisible || mobileLivePreview) && "pointer-events-none opacity-0",
      )}
    >
      <PhoneControls
        guest={guest !== undefined}
        tv={
          tv === null
            ? null
            : {
                ...tv,
                buffering: stalled,
                volume:
                  remote?.volumeSettable === true
                    ? { level: media.muted ? 0 : media.volume, set: commitVolume }
                    : null,
              }
        }
        onFullscreen={toggleFullscreen}
        connecting={chromecast.connecting || chromecast.starting}
        title={heading}
        playing={!media.paused}
        position={position}
        duration={duration}
        tracks={
          <>
            {guest !== undefined ? (
              tracks(
                <TrackPill icon="subtitles" label="Audio & subtitles" aria-label={TRACKS_LABEL} />,
                { defaultTab: "subtitles" },
              )
            ) : (
              <>
                {tracks(
                  <TrackPill
                    icon="subtitles"
                    label={
                      subtitleOptions.find((option) => option.id === subtitleId)?.label ?? "Off"
                    }
                  />,
                  { defaultTab: "subtitles" },
                )}
                {audioOptions.length === 0
                  ? null
                  : tracks(
                      <TrackPill
                        icon="audio"
                        label={
                          audioOptions.find((option) => option.id === audioId)?.label ?? "Audio"
                        }
                      />,
                      { defaultTab: "audio" },
                    )}
              </>
            )}
            {episodePicker(<TrackPill icon="episodes" label="Episodes" />)}
            {canChangeSpeed
              ? speedMenu(
                  <TrackPill
                    icon="speed"
                    label={formatSpeed(playbackRate)}
                    aria-label={speedButtonLabel(playbackRate)}
                  />,
                )
              : null}
            {scrubbing.chapters.length === 0
              ? null
              : chapterMenu(
                  <TrackPill
                    icon="chapters"
                    label={currentChapter?.title ?? "Chapters"}
                    aria-label={`Chapters: ${currentChapter?.title ?? "none playing"}`}
                  />,
                )}
          </>
        }
        onClose={backToDetails}
        onPlayPause={togglePlay}
        onSkip={skip}
        onSeek={(seconds) => setScrub(seconds)}
        onSeekCommit={seekTo}
        scrub={scrubProps}
        locked={locked}
        onRoom={session === null ? onRoom : undefined}
        castMenu={canCast ? castMenu : undefined}
        sleepTimer={showSleepTimer ? { menu: sleepMenu, timeLeft: sleepTimeLeft } : undefined}
        bottomBarRef={setControlsTop}
      />
    </div>
  ) : null;

  return (
    <div
      ref={setFrame}
      data-testid="player"
      tabIndex={-1}
      className={cn(
        "fixed inset-0 flex bg-dark-bg text-text outline-none select-none",
        portraitSession ? "flex-col" : "flex-row",
        !controlsVisible && "cursor-none",
      )}
    >
      <div
        className={cn(
          "relative",
          portraitSession
            ? "mt-[env(safe-area-inset-top)] aspect-video w-full shrink-0"
            : "min-w-0 grow",
        )}
      >
        <div className="absolute inset-0">
          {videoElement}
          <SubtitleOverlay
            video={video}
            trackId={shownSubtitle}
            style={appearance.style}
            delayMs={snapshot?.subtitleDelayMs ?? 0}
            controls={skipButton ?? undoButton ?? controlsTop}
            raised={
              (skipButton !== null ||
                undoButton !== null ||
                controlsVisible ||
                timingPreview.open) &&
              casting === null &&
              !nativeSubtitles
            }
            native={nativeSubtitles}
          />
          {casting === null || tv !== null ? null : (
            <CastingState deviceName={casting.deviceName} />
          )}
        </div>
        {portraitSession ? (
          <PhoneSessionVideoChrome
            label={together.mayControl ? null : `${together.hostName} is hosting`}
            playing={!media.paused}
            position={position}
            duration={duration}
            onPlayPause={together.mayControl ? togglePlay : null}
            onFullscreen={toggleFullscreen}
          />
        ) : desktop ? (
          desktopControls
        ) : (
          phoneControls
        )}
        {center}
        <div className="on-media pointer-events-none absolute top-8 left-1/2 z-40 flex -translate-x-1/2 flex-col items-center gap-2">
          <SubtitleDelayNotice text={subtitleDelay.notice} />
          <SubtitleBurnErrorNotice text={burnErrorNotice} />
        </div>
        {fileId === undefined ||
        duration <= 0 ||
        segments.length === 0 ||
        locked !== undefined ? null : (
          <SegmentSkip
            key={`${fileId}:${session?.sessionId ?? ""}`}
            container={overlays}
            skipRef={setSkipButton}
            undoRef={setUndoButton}
            segments={segments}
            position={progress.position}
            enabled={
              (showChrome || bufferingSolo) &&
              !editing &&
              !sleepPauses &&
              together.mode !== "loading" &&
              scrub === null &&
              leaving === null &&
              !asking &&
              together.starting === undefined
            }
            settings={userSettings ?? {}}
            duration={duration}
            context={{
              solo: together.mode === "solo",
              continued: continuing === true,
              episodeNumber: episode?.episodeNumber,
              recent: coreStart?.recentPrevious === true,
            }}
            paused={media.paused}
            ended={media.ended}
            seekTo={movePlayhead}
            play={play}
            onSkip={(segment, toSeconds, fromSeconds) => {
              controller?.recordViewerAction(
                PlayerDiagnostics.skipAction(segment, toSeconds),
                fromSeconds,
              );
            }}
            onUndo={(toSeconds, fromSeconds) => {
              controller?.recordViewerAction(PlayerDiagnostics.seekAction(toSeconds), fromSeconds);
            }}
            layout={layout}
            portraitSession={portraitSession}
          />
        )}
        {showClose ? (
          <CreditsActions
            onClose={backToDetails}
            onWatchCredits={() => setCreditsDismissed(true)}
          />
        ) : null}
        {showNext ? (
          <AutoplayNext
            next={"itemId" in upcoming ? upcoming.video : upcoming}
            still={"itemId" in upcoming ? undefined : artworkUrl(upcoming.still, "card")}
            actions={{
              kind: "advance",
              countdownMs: countingDown ? (countdown ?? AUTOPLAY_COUNTDOWN.totalMs) : null,
              onPlayNext: () => {
                controller?.recordViewerAction(
                  ViewerAction.cases.Episode.make({ how: "play-next" }),
                  output === null ? undefined : output.positionMs() / 1000,
                );
                playNext();
              },
              onWatchCredits: () => setCreditsDismissed(true),
            }}
          />
        ) : null}
        {sessionCard === null ? null : (
          <AutoplayNext
            next={sessionCard.episode}
            still={artworkUrl(sessionCard.episode.still, "card")}
            actions={
              sessionCard.canWatchCredits
                ? {
                    kind: "advance",
                    countdownMs: sessionCard.countdownMs,
                    onPlayNext: () => {
                      controller?.recordViewerAction(
                        ViewerAction.cases.Episode.make({ how: "play-next" }),
                        output === null ? undefined : output.positionMs() / 1000,
                      );
                      sessionPlayQueued();
                    },
                    onWatchCredits: follow.watchCredits,
                  }
                : {
                    kind: "follow",
                    countdownMs: sessionCard.countdownMs,
                    onPlayNext: sessionCard.canPlayNow
                      ? () => {
                          controller?.recordViewerAction(
                            ViewerAction.cases.Episode.make({ how: "play-next" }),
                            output === null ? undefined : output.positionMs() / 1000,
                          );
                          sessionPlayQueued();
                        }
                      : null,
                    onClose: () => setClosedCard(sessionCard.episode.id),
                  }
            }
          />
        )}
      </div>
      {session === null || (!sidePanel && !portraitSession) ? null : (
        <SessionPanel
          session={session}
          rows={rows}
          paused={sessionPaused}
          queue={follow.queue}
          actions={together.actions}
          className={
            portraitSession
              ? "min-h-0 w-full grow pb-[max(env(safe-area-inset-bottom),var(--spacing-7))]"
              : "h-full w-95 shrink-0 border-l border-hairline"
          }
        />
      )}
      {overlays === null ? null : (
        <>
          <StartSessionDialog
            open={together.starting !== undefined}
            link={together.starting ?? null}
            container={overlays}
            onCopy={together.actions.copyLink}
            onCancel={together.actions.cancelStart}
            onStart={together.actions.confirmStart}
          />
          <CustomSleepTimerDialog
            open={customSleepOpen && showSleepTimer}
            container={overlays}
            onOpenChange={setCustomSleepOpen}
            onStart={(minutes) => {
              const choice = { kind: "after", minutes } as const;

              controller?.recordViewerAction(
                PlayerDiagnostics.sleepTimerAction(choice),
                output === null ? undefined : output.positionMs() / 1000,
              );
              sleepTimer.set(choice);
            }}
          />
          <LeaveDialog
            open={leaving !== null}
            container={overlays}
            returnFocus={focusAfterLeaving}
            onStay={stay}
            onLeave={backToDetails}
          />
          <StillWatchingDialog
            open={asking}
            container={overlays}
            onContinue={() => {
              stillWatching.continueWatching();
              controller?.recordViewerAction(
                ViewerAction.cases.Episode.make({ how: "play-next" }),
                output === null ? undefined : output.positionMs() / 1000,
              );
              playNext();
            }}
            onDone={stillWatching.done}
          />
          {guest === undefined ? (
            <MemberPlayerMenu
              context={{ navigate, query: menuQuery, scopes, player: commands }}
              open={menu}
              container={overlays}
              onOpenChange={(open) => {
                setMenu(open);

                if (!open) setMenuQuery("");
              }}
              onQueryChange={(text, page) => {
                if (page.id === "root") setMenuQuery(text);
              }}
            />
          ) : null}
        </>
      )}
      <div ref={setOverlays} className="contents cursor-auto select-text" />
    </div>
  );
}
