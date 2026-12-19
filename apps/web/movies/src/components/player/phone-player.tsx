/**
 * The player on phones: glass circle buttons, a centered transport, Netflix-style brightness (left)
 * and volume (right) sliders, and track pills.
 *
 * Web pages cannot change the screen's brightness, so the brightness slider dims the video itself;
 * iPhones keep the volume with their buttons, so the volume slider shows only where the page can
 * set it.
 */
import { Slider } from "@base-ui/react/slider";
import { PauseGlyph, PlayGlyph } from "@lar-media/ui/components/icons";
import { Scrubber } from "@lar-media/ui/components/player-controls";
import { useLiveValue } from "@lar-media/ui/lib/live-value";
import type { LiveValue } from "@lar-media/ui/lib/live-value";
import { formatTimecode } from "@lar-media/ui/lib/timecode";
import { cn } from "@lar-media/ui/lib/utils";
import {
  CaptionsIcon,
  CastIcon,
  GalleryVerticalEndIcon,
  GaugeIcon,
  ListVideoIcon,
  LockIcon,
  Maximize2Icon,
  MinusIcon,
  MoonIcon,
  PlusIcon,
  SunIcon,
  UsersIcon,
  Volume1Icon,
  Volume2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { ComponentProps, ReactElement, ReactNode, Ref } from "react";

import { sleepTimerButtonLabel } from "./sleep-timer-menu";

function GlassButton({
  className,
  ...props
}: ComponentProps<"button"> & { readonly "aria-label": string }) {
  return (
    <button
      type="button"
      className={cn(
        "flex h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-pill bg-text/18 text-text [&_svg]:size-4.5",
        className,
      )}
      {...props}
    />
  );
}

function SkipGlyph({ forward }: { readonly forward: boolean }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden className="size-9">
      <path
        d={forward ? "M21 12a9 9 0 1 1-3-6.7L21 8" : "M3 12a9 9 0 1 0 3-6.7L3 8"}
        className="stroke-current"
        strokeWidth="1.75"
        strokeLinecap="round"
      />
      <path
        d={forward ? "M21 3v5h-5" : "M3 3v5h5"}
        className="stroke-current"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <text
        x={forward ? 11.5 : 12.5}
        y="15.2"
        textAnchor="middle"
        className="fill-current font-sans font-bold"
        fontSize="7"
      >
        10
      </text>
    </svg>
  );
}

function SideSlider({
  label,
  value,
  onChange,
  onCommit,
  icon,
  className,
}: {
  readonly label: string;
  readonly value: number;
  readonly onChange: (value: number) => void;
  readonly onCommit?: ((value: number) => void) | undefined;
  readonly icon: ReactNode;
  readonly className?: string;
}) {
  const [moving, setMoving] = useState<number | null>(null);
  const movingNow = useRef<number | null>(null);

  const move = (next: number | null): void => {
    movingNow.current = next;
    setMoving(next);
  };

  const settle = (): void => {
    const last = movingNow.current;

    if (last === null) return;
    move(null);
    onCommit?.(last);
  };

  const settleCut = useEffectEvent(settle);

  useEffect(() => {
    const cut = (): void => settleCut();

    window.addEventListener("blur", cut);

    return () => window.removeEventListener("blur", cut);
  }, []);

  return (
    <div
      className={cn(
        "flex h-full max-h-44 w-11 flex-col items-center justify-center gap-2",
        className,
      )}
    >
      <Slider.Root
        orientation="vertical"
        min={0}
        max={1}
        step={0.05}
        value={moving ?? value}
        onValueChange={(next) => {
          move(next);
          onChange(next);
        }}
        onValueCommitted={(next) => {
          move(null);
          onCommit?.(next);
        }}
        className="min-h-0 w-full flex-1"
      >
        <Slider.Control
          onPointerCancel={settle}
          className="flex h-full w-full cursor-pointer touch-none justify-center"
        >
          <Slider.Track className="relative h-full w-1 rounded-bar bg-text/30">
            <Slider.Indicator className="w-1 rounded-bar bg-text" />
            <Slider.Thumb aria-label={label} className="size-4 rounded-pill opacity-0" />
          </Slider.Track>
        </Slider.Control>
      </Slider.Root>
      {icon}
    </div>
  );
}

/** A frosted pill under the scrubber: the subtitle or audio track playing, the speed, the chapter, or Episodes. */
export function TrackPill({
  icon,
  label,
  className,
  ...props
}: ComponentProps<"button"> & {
  readonly icon: "subtitles" | "audio" | "chapters" | "episodes" | "speed";
  readonly label: string;
}) {
  return (
    <button
      type="button"
      className={cn(
        "flex h-11 min-w-0 shrink-0 cursor-pointer items-center gap-1.5 rounded-pill bg-text/18 px-3.5 font-sans text-label/caption font-semibold text-text @max-xs/player:px-2 [&_svg]:size-4",
        className,
      )}
      {...props}
    >
      {icon === "subtitles" ? <CaptionsIcon strokeWidth={1.75} aria-hidden /> : null}
      {icon === "audio" ? <Volume1Icon strokeWidth={1.75} aria-hidden /> : null}
      {icon === "chapters" ? <ListVideoIcon strokeWidth={1.75} aria-hidden /> : null}
      {icon === "episodes" ? <GalleryVerticalEndIcon strokeWidth={1.75} aria-hidden /> : null}
      {icon === "speed" ? <GaugeIcon strokeWidth={1.75} aria-hidden /> : null}
      <span className="truncate">{label}</span>
    </button>
  );
}

type ScrubDetails = Pick<
  ComponentProps<typeof Scrubber>,
  "describe" | "chapters" | "preview" | "onPreviewStart"
>;

/** The time played, the scrubber, and the time left: what follows the position. */
function PhonePositionRow({
  position,
  duration,
  onSeek,
  onSeekCommit,
  scrub,
}: {
  readonly position: LiveValue<number>;
  readonly duration: number;
  readonly onSeek: (seconds: number) => void;
  readonly onSeekCommit: (seconds: number) => void;
  readonly scrub?: ScrubDetails | undefined;
}) {
  const seconds = useLiveValue(position, (value) => value);

  return (
    <div className="flex items-center gap-2">
      <span className="shrink-0 font-mono text-caption/caption text-text">
        {formatTimecode(seconds)}
      </span>
      <Scrubber
        position={seconds}
        duration={duration}
        onSeek={onSeek}
        onSeekCommit={onSeekCommit}
        {...scrub}
      />
      <span className="shrink-0 text-right font-mono text-caption/caption text-text">
        {formatTimecode(seconds - duration)}
      </span>
    </div>
  );
}

/** Back 10 seconds, play or pause, and forward 10 seconds, centered over the video. */
function PhoneTransport({
  remote,
  playing,
  onPlayPause,
  onSkip,
}: {
  readonly remote: boolean;
  readonly playing: boolean;
  readonly onPlayPause: () => void;
  readonly onSkip: (seconds: number) => void;
}) {
  return (
    <>
      <button
        type="button"
        aria-label="Back 10 seconds"
        className={cn(
          "grid size-11 shrink-0 cursor-pointer place-items-center text-text",
          remote && "rounded-full bg-text/10",
        )}
        onClick={() => onSkip(-10)}
      >
        <SkipGlyph forward={false} />
      </button>
      <button
        type="button"
        aria-label={playing ? "Pause" : "Play"}
        className={cn(
          "grid size-16 shrink-0 cursor-pointer place-items-center",
          remote ? "rounded-full bg-text text-dark-bg [&_svg]:size-9" : "text-text [&_svg]:size-12",
        )}
        onClick={onPlayPause}
      >
        {playing ? <PauseGlyph /> : <PlayGlyph />}
      </button>
      <button
        type="button"
        aria-label="Forward 10 seconds"
        className={cn(
          "grid size-11 shrink-0 cursor-pointer place-items-center text-text",
          remote && "rounded-full bg-text/10",
        )}
        onClick={() => onSkip(10)}
      >
        <SkipGlyph forward />
      </button>
    </>
  );
}

/** Touch controls for local playback and the guest remote while the TV plays. */
export function PhoneControls({
  guest,
  connecting,
  tv,
  onFullscreen,
  title,
  playing,
  position,
  duration,
  brightness,
  volume,
  tracks,
  onClose,
  onPlayPause,
  onSkip,
  onSeek,
  onSeekCommit,
  scrub,
  onBrightness,
  onVolume,
  onVolumeCommit,
  locked,
  onRoom,
  castMenu,
  sleepTimer,
  bottomBarRef,
}: {
  readonly guest: boolean;
  readonly connecting: boolean;
  readonly tv: {
    readonly buffering: boolean;
    readonly name: string;
    readonly action: string;
    readonly choose: () => void;
  } | null;
  readonly onFullscreen: () => void;
  readonly title: string;
  readonly playing: boolean;
  /** Seconds played; only the scrubber row follows it as it moves. */
  readonly position: LiveValue<number>;
  readonly duration: number;
  readonly brightness: number;
  readonly volume: number | null;
  readonly tracks: ReactNode;
  readonly onClose: () => void;
  readonly onPlayPause: () => void;
  readonly onSkip: (seconds: number) => void;
  readonly onSeek: (seconds: number) => void;
  readonly onSeekCommit: (seconds: number) => void;
  readonly scrub?: ScrubDetails;
  readonly onBrightness: (value: number) => void;
  readonly onVolume: (value: number) => void;
  /** Where the volume slider settled, which unmuting from silence returns to. */
  readonly onVolumeCommit: (value: number) => void;
  /**
   * Replaces the transport with a lock line, such as `Only Lucía can pause or seek`, for a group
   * session's member who may not control it.
   */
  readonly locked?: string | undefined;
  /** Opens Watch together; omit to hide the button. */
  readonly onRoom?: (() => void) | undefined;
  /** Wraps the cast button in the cast menu, where this browser can play elsewhere. */
  readonly castMenu?: ((trigger: ReactElement) => ReactNode) | undefined;
  /**
   * The sleep timer button: `menu` wraps it in the timer's menu, and `timeLeft`, such as `29:41`,
   * shows beside its icon while a timer runs. Omit to hide the button.
   */
  readonly sleepTimer?:
    | {
        readonly menu: (trigger: ReactElement) => ReactNode;
        readonly timeLeft: string | null;
      }
    | undefined;
  /** The bar of scrubber and track pills along the bottom. */
  readonly bottomBarRef?: Ref<HTMLDivElement> | undefined;
}) {
  return (
    <div
      className={cn(
        "on-media @container/player absolute inset-0 flex flex-col gap-2 overflow-y-auto pt-[max(var(--spacing-2),env(safe-area-inset-top))] pr-[max(var(--spacing-4),env(safe-area-inset-right))] pb-[max(var(--spacing-2),env(safe-area-inset-bottom))] pl-[max(var(--spacing-4),env(safe-area-inset-left))] font-sans",
        tv === null
          ? "bg-linear-to-b from-dark-bg/65 via-dark-bg/25 via-35% to-dark-bg/85"
          : "bg-dark-bg",
      )}
    >
      <div className="mx-auto flex w-full max-w-5xl shrink-0 items-center gap-2">
        <GlassButton aria-label="Close player" onClick={onClose}>
          <XIcon strokeWidth={2.25} aria-hidden />
        </GlassButton>
        <div className="min-w-0 grow text-center">
          <p className="truncate text-body/5 font-semibold text-text">{title}</p>
          {tv === null ? null : (
            <output className="mt-1 flex items-center justify-center gap-1.5 text-label/caption text-text-muted">
              <CastIcon aria-hidden className="size-4 shrink-0 text-accent" />
              <span className="truncate">
                {tv.buffering ? "Buffering on" : "Playing on"} {tv.name}
              </span>
            </output>
          )}
        </div>
        <div className="flex shrink-0 gap-2">
          {onRoom === undefined ? null : (
            <GlassButton aria-label="Watch together" onClick={onRoom} className="relative">
              <UsersIcon strokeWidth={1.75} aria-hidden />
            </GlassButton>
          )}
          {sleepTimer?.menu(
            <GlassButton
              aria-label={sleepTimerButtonLabel(sleepTimer.timeLeft)}
              className={sleepTimer.timeLeft === null ? undefined : "@sm/player:px-3"}
            >
              <MoonIcon strokeWidth={1.75} aria-hidden />
              {sleepTimer.timeLeft === null ? null : (
                <span className="hidden text-label/caption font-semibold tabular-nums @sm/player:inline">
                  {sleepTimer.timeLeft}
                </span>
              )}
            </GlassButton>,
          )}
          {tv === null
            ? castMenu?.(
                <GlassButton
                  aria-label={guest ? "Watch on TV" : "Cast"}
                  className={guest ? "px-3" : undefined}
                >
                  <CastIcon strokeWidth={1.75} aria-hidden />
                  {guest ? (
                    <span className="text-label/caption font-semibold">
                      <span className="hidden @xs/player:inline">
                        {connecting ? "Connecting…" : "Watch on TV"}
                      </span>
                      <span className="@xs/player:hidden">TV</span>
                    </span>
                  ) : null}
                </GlassButton>,
              )
            : null}
        </div>
      </div>
      <div
        className={cn(
          "mx-auto flex w-full max-w-2xl grow flex-col items-center justify-center gap-3",
          tv !== null && "[@media(max-height:19rem)]:@md/player:flex-row",
        )}
      >
        <div
          className={cn(
            "relative flex min-h-16 w-full flex-1 items-center justify-center gap-[clamp(var(--spacing-2),6cqw,var(--spacing-12))] @max-2xs/player:gap-2",
            tv === null ? "max-h-48" : "max-h-28",
          )}
        >
          {locked === undefined ? (
            <PhoneTransport
              remote={tv !== null}
              playing={playing}
              onPlayPause={onPlayPause}
              onSkip={onSkip}
            />
          ) : (
            <span className="mx-12 flex items-center gap-1.5 rounded-pill bg-dark-bg/45 px-2.5 py-1 text-caption/caption text-text">
              <LockIcon className="size-3.25" strokeWidth={2} aria-hidden />
              {locked}
            </span>
          )}
          {tv === null ? (
            <SideSlider
              label="Brightness"
              value={brightness}
              onChange={onBrightness}
              icon={<SunIcon className="size-5 text-text" strokeWidth={1.75} aria-hidden />}
              className="absolute left-0 @max-2xs/player:-left-3"
            />
          ) : null}
          {tv !== null || volume === null ? null : (
            <SideSlider
              label="Volume"
              value={volume}
              onChange={onVolume}
              onCommit={onVolumeCommit}
              icon={<Volume2Icon className="size-5 text-text" strokeWidth={1.75} aria-hidden />}
              className="absolute right-0 @max-2xs/player:-right-3"
            />
          )}
        </div>
        {tv !== null && volume !== null ? (
          <div className="flex shrink-0 items-center justify-center gap-3">
            <GlassButton aria-label="Volume down" onClick={() => onVolumeCommit(volume - 0.05)}>
              <MinusIcon aria-hidden />
            </GlassButton>
            <span className="flex items-center gap-2 text-label/label tabular-nums">
              <Volume2Icon className="size-5" aria-hidden />
              {Math.round(volume * 100)}%
            </span>
            <GlassButton aria-label="Volume up" onClick={() => onVolumeCommit(volume + 0.05)}>
              <PlusIcon aria-hidden />
            </GlassButton>
          </div>
        ) : null}
      </div>
      <div
        ref={bottomBarRef}
        className={cn(
          "mx-auto flex w-full shrink-0 flex-col gap-1",
          tv === null ? "max-w-3xl" : "max-w-lg",
        )}
      >
        <PhonePositionRow
          position={position}
          duration={duration}
          onSeek={onSeek}
          onSeekCommit={onSeekCommit}
          scrub={scrub}
        />
        <div className={cn("flex items-center gap-2", tv !== null && "flex-wrap justify-center")}>
          <div
            className={cn(
              "flex min-w-0 justify-center-safe gap-2 [&_button]:max-w-full",
              guest ? "flex-wrap" : "overflow-x-auto overscroll-x-contain",
              tv === null && "grow",
            )}
          >
            {tracks}
          </div>
          {tv === null ? (
            <GlassButton aria-label="Full screen" onClick={onFullscreen}>
              <Maximize2Icon strokeWidth={1.75} aria-hidden />
            </GlassButton>
          ) : (
            <GlassButton
              aria-label={tv.action}
              className="px-4 text-label/caption font-semibold"
              onClick={tv.choose}
            >
              {tv.action}
            </GlassButton>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * The video overlays of a group session on a phone held upright, with the session
 * under the video: who hosts, or play and pause for a member who may control, and full screen.
 */
export function PhoneSessionVideoChrome({
  label,
  playing,
  position,
  duration,
  onPlayPause,
  onFullscreen,
}: {
  /** The lock line for a member who may not control, such as `Lucía is hosting`. */
  readonly label: string | null;
  readonly playing: boolean;
  /** Seconds played, which the progress line along the bottom follows. */
  readonly position: LiveValue<number>;
  readonly duration: number;
  /** Plays or pauses for everyone; null for a member who may not control. */
  readonly onPlayPause: (() => void) | null;
  readonly onFullscreen: () => void;
}) {
  return (
    <div className="on-media pointer-events-none absolute inset-0 bg-linear-to-b from-transparent from-45% to-dark-bg/60 font-sans">
      {label === null ? null : (
        <span className="absolute bottom-4 left-3 flex h-7 items-center gap-1.5 rounded-pill bg-dark-bg/45 pr-2.5 pl-2 text-caption/caption font-semibold text-text">
          <LockIcon className="size-3.25" strokeWidth={2} aria-hidden />
          {label}
        </span>
      )}
      {onPlayPause === null ? null : (
        <button
          type="button"
          aria-label={playing ? "Pause" : "Play"}
          onClick={onPlayPause}
          className="pointer-events-auto absolute bottom-4 left-3 flex size-7 cursor-pointer items-center justify-center rounded-pill bg-dark-bg/45 text-text [&_svg]:size-3.5"
        >
          {playing ? <PauseGlyph /> : <PlayGlyph />}
        </button>
      )}
      <button
        type="button"
        aria-label="Full screen"
        onClick={onFullscreen}
        className="pointer-events-auto absolute right-3 bottom-4 flex size-7 cursor-pointer items-center justify-center rounded-pill bg-dark-bg/45 text-text"
      >
        <Maximize2Icon className="size-3.5" strokeWidth={2} aria-hidden />
      </button>
      <ProgressStripe position={position} duration={duration} />
    </div>
  );
}

/** The thin progress line along the video's bottom edge. */
function ProgressStripe({
  position,
  duration,
}: {
  readonly position: LiveValue<number>;
  readonly duration: number;
}) {
  const fraction = useLiveValue(position, (seconds) =>
    duration <= 0 ? 0 : Math.min(1, seconds / duration),
  );

  return (
    <div className="absolute inset-x-0 bottom-0 flex h-0.75 bg-text/25">
      <div className="h-0.75 bg-accent" style={{ width: `${String(fraction * 100)}%` }} />
    </div>
  );
}
