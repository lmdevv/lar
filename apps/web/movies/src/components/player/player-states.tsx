import { Button } from "@lar-media/ui/components/button";
import { PlayGlyph } from "@lar-media/ui/components/icons";
import { ProgressRing } from "@lar-media/ui/components/progress-ring";
import { Spinner } from "@lar-media/ui/components/spinner";
import { useLiveValue } from "@lar-media/ui/lib/live-value";
import type { LiveValue } from "@lar-media/ui/lib/live-value";
import { formatTimecode } from "@lar-media/ui/lib/timecode";
import { cn } from "@lar-media/ui/lib/utils";
import { CaptionsIcon, FileXIcon, FlagIcon, RotateCcwIcon } from "lucide-react";
import type { ReactNode } from "react";

import type { PreparingStage } from "@/playback/playback-controller";

const timecode = (ms: number): string => formatTimecode(ms / 1000);

function Layer({
  className,
  children,
}: {
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "on-media absolute inset-0 flex flex-col items-center justify-center px-6",
        className,
      )}
    >
      {children}
    </div>
  );
}

/** Welcome back, with where the person stopped, and resume or start over. */
export function ResumePrompt({
  titleLabel,
  personName,
  positionMs,
  durationMs,
  onResume,
  onStartOver,
}: {
  readonly titleLabel: string;
  readonly personName: string;
  readonly positionMs: number;
  readonly durationMs: number;
  readonly onResume: () => void;
  readonly onStartOver: () => void;
}) {
  const fraction = durationMs <= 0 ? 0 : Math.min(1, positionMs / durationMs);

  return (
    <div className="on-media absolute inset-0 flex flex-col justify-end bg-linear-to-r from-dark-bg/82 via-dark-bg/55 to-dark-bg/15 px-6 pb-16 md:px-24 md:pb-28">
      <div className="flex w-full max-w-dialog flex-col gap-7">
        <div className="flex flex-col gap-2">
          <p className="font-sans text-label/label font-semibold tracking-caps text-text-muted uppercase">
            {titleLabel}
          </p>
          <h1 className="font-sans text-title/title font-heavy tracking-display text-text md:text-display/display">
            Welcome back, {personName}
          </h1>
        </div>
        <div className="flex w-full max-w-110 items-center gap-4">
          <div className="flex h-1 grow rounded-bar bg-text/25">
            <div
              className="h-1 rounded-bar bg-accent"
              style={{ width: `${String(fraction * 100)}%` }}
            />
          </div>
          <span className="font-mono text-label/caption text-text-muted">
            {timecode(positionMs)} / {timecode(durationMs)}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button size="lg" className="h-13 text-button/5" autoFocus onClick={onResume}>
            <PlayGlyph />
            Resume from {timecode(positionMs)}
          </Button>
          <Button
            variant="secondary"
            size="lg"
            className="h-13 text-button/5"
            onClick={onStartOver}
          >
            <RotateCcwIcon strokeWidth={1.75} aria-hidden />
            Start from beginning
          </Button>
        </div>
      </div>
    </div>
  );
}

function BufferedAheadText({ bufferedAhead }: { readonly bufferedAhead: LiveValue<number> }) {
  const tenths = useLiveValue(bufferedAhead, (seconds) =>
    seconds > 0 ? Math.round(seconds * 10) : 0,
  );

  if (tenths <= 0) return null;

  return (
    <p className="font-mono text-caption/caption text-text-muted tabular-nums">
      {(tenths / 10).toFixed(1)} s buffered
    </p>
  );
}

const preparingHeading = (stage: PreparingStage, slowStartup: boolean): string => {
  if (stage === "switching") return "Changing quality";

  if (slowStartup) return "Still loading";

  return stage === "loading" ? "Loading video" : "Starting video";
};

/** Negotiating and loading a stream, showing stage, quality, real buffer, and a slow-start step-down. */
export function PreparingStream({
  titleLabel,
  startAtMs,
  stage,
  slowStartup,
  canStepDown,
  qualityLabel,
  bufferedAhead,
  onStepDown,
}: {
  readonly titleLabel: string;
  readonly startAtMs: number;
  readonly stage: PreparingStage;
  readonly slowStartup: boolean;
  readonly canStepDown: boolean;
  readonly qualityLabel: string;
  readonly bufferedAhead: LiveValue<number>;
  readonly onStepDown?: () => void;
}) {
  const heading = preparingHeading(stage, slowStartup);

  return (
    <Layer className="gap-6 bg-dark-bg/78 motion-safe:animate-in motion-safe:fade-in motion-safe:delay-200 motion-safe:fill-mode-backwards">
      <Spinner className="size-10 text-text" />
      <div className="flex max-w-md flex-col items-center gap-2 px-4 text-center">
        {titleLabel === "" ? null : (
          <p className="font-sans text-label/label font-semibold tracking-caps text-text-muted uppercase">
            {titleLabel}
          </p>
        )}
        <h2
          aria-live="polite"
          aria-atomic="true"
          className="font-sans text-title/title font-heavy tracking-tight text-text"
        >
          {heading}
        </h2>
        <p className="rounded-pill border border-text/15 bg-text/8 px-3 py-1 font-sans text-caption/caption font-semibold text-text-muted">
          {qualityLabel}
        </p>
      </div>
      <div className="flex flex-col items-center gap-2 text-center">
        <BufferedAheadText bufferedAhead={bufferedAhead} />
        {startAtMs <= 0 ? null : (
          <p className="font-mono text-caption/caption text-text-muted tabular-nums">
            Starting at {timecode(startAtMs)}
          </p>
        )}
      </div>
      {slowStartup && canStepDown && onStepDown !== undefined ? (
        <Button variant="secondary" size="md" className="text-body/label" onClick={onStepDown}>
          Try 480p
        </Button>
      ) : null}
    </Layer>
  );
}

/** The stream stalled; the ring fills as the buffer refills. */
export function Buffering({ fraction }: { readonly fraction: number }) {
  const percent = Math.round(Math.min(1, Math.max(0, fraction)) * 100);

  return (
    <Layer className="pointer-events-none gap-4 bg-dark-bg/35">
      <ProgressRing value={fraction} label="Buffering" className="text-text" />
      <span className="font-mono text-label/caption text-text">{percent}%</span>
    </Layer>
  );
}

/** A path failed and the player negotiates the next one. */
export function TryingAnotherWay({
  positionMs,
  onBack,
}: {
  readonly positionMs: number;
  readonly onBack: () => void;
}) {
  return (
    <Layer className="bg-dark-bg/78">
      <div className="flex w-130 max-w-full flex-col items-center gap-8">
        <Spinner className="size-12 text-text" label="Trying another way to play" />
        <div className="flex flex-col items-center gap-2 text-center">
          <h2 className="font-sans text-title/title font-heavy tracking-tight text-text">
            Trying another way to play
          </h2>
          <p className="font-sans text-body/body text-text-muted">
            Resuming at {timecode(positionMs)}
          </p>
        </div>
        <Button variant="ghost" size="sm" className="text-label/caption" onClick={onBack}>
          Back to details
        </Button>
      </div>
    </Layer>
  );
}

/**
 * A calm stop. `missing` is the file that was moved or went offline; other stops say
 * what happened in `title` and `description`.
 */
export function PlaybackStopped({
  missing,
  title,
  description,
  onBack,
  secondary,
}: {
  readonly missing: boolean;
  readonly title: string;
  readonly description: string;
  readonly onBack: () => void;
  /** A second action, such as Report to admin or Try again. */
  readonly secondary?: { readonly label: string; readonly onClick: () => void } | undefined;
}) {
  return (
    <Layer className="bg-dark-bg/88">
      <div className="flex w-dialog max-w-full flex-col gap-7">
        {missing ? <FileXIcon className="size-10 text-text" strokeWidth={1.5} aria-hidden /> : null}
        <div className="flex flex-col gap-2.5">
          <h2 className="font-sans text-title/title font-heavy tracking-tight text-text">
            {title}
          </h2>
          <p className="font-sans text-body/body text-text-muted">{description}</p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button
            variant="inverse"
            size="md"
            className="text-body/label"
            autoFocus
            onClick={onBack}
          >
            Back to details
          </Button>
          {secondary === undefined ? null : (
            <Button
              variant="secondary"
              size="md"
              className="text-body/label"
              onClick={secondary.onClick}
            >
              {missing ? <FlagIcon strokeWidth={1.75} aria-hidden /> : null}
              {secondary.label}
            </Button>
          )}
        </div>
      </div>
    </Layer>
  );
}

/** The browser wants a click before it plays; one big play button gives it one. */
export function PressPlay({ onPlay }: { readonly onPlay: () => void }) {
  return (
    <Layer className="bg-dark-bg/35">
      <button
        type="button"
        aria-label="Play"
        onClick={onPlay}
        className="flex size-18 cursor-pointer items-center justify-center rounded-pill bg-dark-bg/55 text-text transition-colors hover:bg-dark-bg/75 [&_svg]:size-8"
      >
        <PlayGlyph />
      </button>
    </Layer>
  );
}

/**
 * A moment's notice at the top of the frame after G or H, or a command, moved the subtitle delay:
 * the delay now, such as `+0.5 s`, or why it cannot apply. The live region stays mounted and only
 * its content comes and goes, so screen readers announce each change.
 */
export function SubtitleDelayNotice({ text }: { readonly text: string | null }) {
  return (
    <output className="on-media pointer-events-none absolute top-8 left-1/2 -translate-x-1/2">
      {text === null ? null : (
        <span className="flex h-10 items-center gap-2 rounded-pill border border-text/10 bg-glass px-4 font-sans text-label/label text-text shadow-glass backdrop-blur-xl [&_svg]:size-4">
          <CaptionsIcon strokeWidth={1.75} aria-hidden />
          <span className="text-text-muted">Subtitle delay</span>
          <span className="font-semibold tabular-nums">{text}</span>
        </span>
      )}
    </output>
  );
}
