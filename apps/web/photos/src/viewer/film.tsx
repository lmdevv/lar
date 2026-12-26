import { PauseGlyph, PlayGlyph } from "@lar-media/ui/components/icons";
import { PlayerButton, Scrubber } from "@lar-media/ui/components/player-controls";
import { Spinner } from "@lar-media/ui/components/spinner";
import { buttonVariants } from "@lar-media/ui/lib/button-variants";
import { unlessYielding } from "@lar-media/ui/lib/focus-policy";
import { formatTimecode } from "@lar-media/ui/lib/timecode";
import { cn } from "@lar-media/ui/lib/utils";
import { Volume2Icon, VolumeXIcon } from "lucide-react";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import type { Ref } from "react";

import { useFile } from "@/library/pictures";
import type { PictureFile } from "@/timeline/tile";
import { useSaving } from "@/view/use-saving";

import type { Size } from "./zoom";

/** What a film does now, as its video element last said. */
interface Playing {
  readonly playing: boolean;
  /** Whether it stopped to wait for more of the file. */
  readonly waiting: boolean;
  readonly position: number;
  readonly duration: number;
  readonly muted: boolean;
}

/** What the stage does to its film. */
export interface FilmHandle {
  /** Plays it, or pauses it. */
  readonly toggle: () => void;
}

const NOT_STARTED: Playing = {
  playing: false,
  waiting: false,
  position: 0,
  duration: 0,
  muted: false,
};

const SECOND = 1000;

/** Lets an element go of its file, which it would otherwise go on loading. */
const letGo = (film: HTMLVideoElement): void => {
  film.removeAttribute("src");
  film.load();
};

/** Saves the video itself, which other programs may play. */
function SaveLink({ file }: { readonly file: PictureFile }) {
  return (
    <a
      {...useSaving(file)}
      className={cn(buttonVariants({ variant: "subtle", size: "xs" }), "-mr-3 rounded-pill")}
    >
      Download
    </a>
  );
}

/**
 * Says that a video can't play. That is true both while its copy is on its way, which then plays,
 * and when none could be made.
 */
function NoPlaying({ original }: { readonly original: PictureFile | null }) {
  return (
    <div
      data-controls
      className="absolute inset-x-0 bottom-20 z-10 mx-auto flex w-fit max-w-vw-inset items-center gap-4 rounded-pill bg-dark-bg/70 px-5 py-2 text-label/label font-medium"
    >
      This video can't play here
      {original === null ? null : <SaveLink file={original} />}
    </div>
  );
}

/** What plays a film and moves about in it, and whether it waits for more of its file. */
function Controls({
  now,
  duration,
  quiet,
  onToggle,
  onSeek,
  onMute,
}: {
  readonly now: Playing;
  readonly duration: number;
  readonly quiet: boolean;
  readonly onToggle: () => void;
  readonly onSeek: (position: number) => void;
  readonly onMute: () => void;
}) {
  return (
    <>
      {now.waiting ? (
        <Spinner
          label="Loading"
          className="pointer-events-none absolute top-1/2 left-1/2 size-10 -translate-1/2"
        />
      ) : null}
      {now.playing ? null : (
        <button
          type="button"
          tabIndex={-1}
          aria-hidden
          data-controls
          onClick={onToggle}
          className="absolute top-1/2 left-1/2 z-10 flex size-16 -translate-1/2 cursor-pointer items-center justify-center rounded-pill bg-dark-bg/50"
        >
          <PlayGlyph className="size-8" />
        </button>
      )}
      <div
        data-controls
        data-quiet={(quiet && now.playing) || undefined}
        className="absolute inset-x-0 bottom-0 z-10 flex items-center gap-4 bg-linear-to-t from-dark-bg/80 to-transparent px-4 pt-10 pb-[max(1rem,env(safe-area-inset-bottom))] transition-opacity duration-200 data-quiet:pointer-events-none data-quiet:opacity-0 has-focus-visible:pointer-events-auto has-focus-visible:opacity-100"
      >
        <PlayerButton aria-label={now.playing ? "Pause" : "Play"} onClick={onToggle}>
          {now.playing ? <PauseGlyph /> : <PlayGlyph />}
        </PlayerButton>
        <span className="font-mono text-label/caption tabular-nums">
          {formatTimecode(now.position)}
        </span>
        <Scrubber position={now.position} duration={duration} onSeek={onSeek} />
        <span className="font-mono text-label/caption tabular-nums">
          {formatTimecode(duration)}
        </span>
        <PlayerButton aria-label={now.muted ? "Unmute" : "Mute"} onClick={onMute}>
          {now.muted ? <VolumeXIcon strokeWidth={1.75} /> : <Volume2Icon strokeWidth={1.75} />}
        </PlayerButton>
      </div>
    </>
  );
}

/**
 * A video on the stage, with its own controls. Its address changes when the pass or the file does,
 * and it goes on from the same place, playing or paused as it was. Key it by the photo.
 *
 * @param file - The copy browsers play, or the video itself until there is one.
 * @param original - The video itself, to save one that can't play here.
 * @param durationMs - Its length until the file says it.
 * @param quiet - Whether the controls are out of the way.
 */
export function Film({
  file,
  original,
  durationMs,
  box,
  quiet,
  ref,
}: {
  readonly file: PictureFile;
  readonly original: PictureFile | null;
  readonly durationMs: number | null;
  readonly box: Size;
  readonly quiet: boolean;
  readonly ref: Ref<FilmHandle>;
}) {
  const video = useRef<HTMLVideoElement | null>(null);
  const { address, attempt, unreadable, patience, retry, onError, onStall } = useFile(file);
  const [now, setNow] = useState(NOT_STARTED);
  /** The file the browser plays with no picture, since it has no decoder for it. */
  const [blind, setBlind] = useState<string | null>(null);
  const fileName = `${file.version}/${file.rendition}`;
  const isBlind = blind === fileName;
  const canPlay = !unreadable && !isBlind;
  /** One that failed plays nothing, and Play loads it again. */
  const shown = retry === null ? now : { ...now, playing: false, waiting: false };
  const silence = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** Whether the person wants it to play, through reloads and while it can't. */
  const wanted = useRef(true);
  /** Whether a paused film let its file go, which nothing came of, until the person plays it. */
  const [parked, setParked] = useState(false);
  const duration = now.duration > 0 ? now.duration : (durationMs ?? 0) / SECOND;

  /** Reads the element, but not while it has no file: the place it was at then still holds. */
  const read = (): void => {
    const { current: film } = video;

    if (film === null || film.readyState === HTMLMediaElement.HAVE_NOTHING) return;

    setNow({
      playing: !film.paused && !film.ended,
      waiting: !film.paused && film.readyState < HTMLMediaElement.HAVE_FUTURE_DATA,
      position: film.currentTime,
      duration: Number.isFinite(film.duration) ? film.duration : 0,
      muted: film.muted,
    });
  };

  const play = (film: HTMLVideoElement): void => {
    // A browser that lets no page start sound by itself refuses, and the play button shows.
    film.play().catch(() => read());
  };

  const stall = (): void => {
    const { current: film } = video;

    if (film === null) return;

    if (film.paused && film.readyState > HTMLMediaElement.HAVE_NOTHING) {
      // The browser has what it wants for now, unless it still waits for an answer.
      if (film.networkState !== HTMLMediaElement.NETWORK_LOADING) return;

      letGo(film);
      setParked(true);
    } else if (film.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
      letGo(film);
      onStall();
    }
  };

  /** Gives the file up when it has nothing to say for too long, while the film waits for it. */
  const awaitMore = (): void => {
    clearTimeout(silence.current);
    silence.current = setTimeout(stall, patience);
  };

  const load = useEffectEvent(() => {
    const { current: film } = video;

    if (film === null) return;

    if (address === null || parked) {
      film.pause();

      return;
    }

    film.src = address;
    film.currentTime = now.position;
    awaitMore();

    if (wanted.current) play(film);
  });

  useEffect(() => load(), [address, attempt, parked]);

  const attach = useCallback((film: HTMLVideoElement) => {
    video.current = film;

    return () => {
      video.current = null;
      clearTimeout(silence.current);
      letGo(film);
    };
  }, []);

  const toggle = (): void => {
    const { current: film } = video;

    if (film === null || isBlind) return;

    if (retry !== null) {
      wanted.current = true;
      setParked(false);
      retry();

      return;
    }

    if (parked) {
      wanted.current = true;
      setParked(false);

      return;
    }

    wanted.current = film.paused;

    if (film.paused) play(film);
    else film.pause();
  };

  useImperativeHandle(ref, () => ({ toggle }));

  const seek = (position: number): void => {
    setNow((last) => ({ ...last, position }));

    if (video.current !== null) video.current.currentTime = position;
  };

  const mute = (): void => {
    if (video.current !== null) video.current.muted = !video.current.muted;
  };

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;

    if (event.key === " ") unlessYielding(() => event.repeat || toggle())(event);
    else if (event.key.toLowerCase() === "m") unlessYielding(() => event.repeat || mute())(event);
  });

  useEffect(() => {
    const listen = (event: KeyboardEvent): void => onKeyDown(event);

    document.addEventListener("keydown", listen);

    return () => document.removeEventListener("keydown", listen);
  }, []);

  return (
    <>
      <video
        ref={attach}
        playsInline
        preload="auto"
        aria-hidden
        tabIndex={-1}
        onError={onError}
        onPlay={read}
        onPause={() => {
          read();
          awaitMore();
        }}
        onPlaying={read}
        onWaiting={() => {
          read();
          awaitMore();
        }}
        onProgress={awaitMore}
        onEnded={read}
        onTimeUpdate={read}
        onLoadedMetadata={({ currentTarget }) => {
          if (currentTarget.videoWidth > 0) read();
          else {
            letGo(currentTarget);
            setBlind(fileName);
          }
        }}
        // It can be muted with no file too.
        onVolumeChange={({ currentTarget: { muted } }) => setNow((last) => ({ ...last, muted }))}
        className="pointer-events-none absolute top-1/2 left-1/2 -translate-1/2"
        style={box}
        hidden={!canPlay}
      />
      {canPlay ? (
        <Controls
          now={shown}
          duration={duration}
          quiet={quiet}
          onToggle={toggle}
          onSeek={seek}
          onMute={mute}
        />
      ) : (
        <NoPlaying original={original} />
      )}
    </>
  );
}
