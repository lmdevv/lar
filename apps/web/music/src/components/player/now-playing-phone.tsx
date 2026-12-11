import type { Track } from "@/lib/models";
import { lyricsButton, lyricsOffer } from "@lar-media/player/lyrics";
import type { LyricsAnswer, LyricsOffer } from "@lar-media/player/lyrics";
import { usePlayer } from "@lar-media/player/react";
import { DialogClose } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { ListMusicIcon, MessageCircleIcon, MoreHorizontalIcon } from "lucide-react";
import { useState } from "react";
import type { ReactNode } from "react";

import { ArtistCredits } from "@/components/library/artist-credits";
import { Artwork } from "@/components/library/artwork";
import { LikeButton } from "@/components/library/like-button";
import { TrackMenu } from "@/components/playlists/track-menu";
import { PhonePauseGlyph, PhonePlayGlyph, PhoneSkipGlyph } from "@/components/shell/phone-chrome";
import { useUi } from "@/components/shell/ui-state";
import type { NowPlayingView } from "@/components/shell/views";
import { HOTKEYS } from "@/lib/hotkeys";
import { useArtColors } from "@/lib/use-art-colors";

import { JamButton } from "@/components/jam/jam-band";
import { useJoinedJam } from "@/components/jam/jam";

import { Progress, Volume } from "./controls";
import { LyricsPane } from "./lyrics-view";
import { NEXT_REPEAT, perform, playingElsewhere } from "./player-actions";
import { nowPlayingBackground } from "./now-playing-background";
import { AirPlayGlyph, RepeatGlyph, ShuffleGlyph } from "./now-playing-glyphs";
import { RemotePill } from "./now-playing-remote-pill";
import { UpcomingQueue, useUpNext } from "./queue";

interface PhoneNowPlayingProps {
  readonly track: Track;
  /** `lyrics.get`'s answer for `track`. */
  readonly lyrics: LyricsAnswer;
  readonly view: NowPlayingView;
  readonly onView: (view: NowPlayingView | null) => void;
}

/**
 * Phone Now Playing: the full-screen player, queue, and lyrics on the linear art-tinted
 * background, with the Play on sheet.
 */
export function PhoneNowPlaying({ track, lyrics, view, onView }: PhoneNowPlayingProps) {
  const player = usePlayer();
  const colors = useArtColors(track.artUrl, track.albumId);
  const background = nowPlayingBackground(colors, "linear");
  const queue = view === "queue";
  const playing = player.status === "playing";
  const deviceName = playingElsewhere(player)?.name ?? "This browser";

  return (
    <div
      className={cn(
        "flex flex-col px-5 pt-safe-top-sm pb-safe-bottom-lg",
        view === "player" ? "min-h-full" : "h-full",
      )}
      style={background}
    >
      <DialogClose
        aria-label="Close Now Playing"
        className="flex justify-center rounded-sm pt-1.5 pb-4.5 outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <span className="h-1.25 w-9 rounded-2xs bg-text/35" />
      </DialogClose>

      {view === "lyrics" ? (
        <>
          <TrackHeader track={track} showLike />
          <LyricsPane key={track.id} lyrics={lyrics} layout="phone" className="grow px-2" />
        </>
      ) : null}

      {view === "queue" ? <PhoneQueue track={track} /> : null}
      {view === "player" ? <PhonePlayer track={track} /> : null}
      <div className="flex items-center justify-between px-7.5 pt-4">
        <LyricsButton
          offer={lyricsOffer(lyrics)}
          open={view === "lyrics"}
          onClick={() => onView(view === "lyrics" ? "player" : "lyrics")}
        />
        <PlayOnButton deviceName={deviceName} showName={view === "player"} />
        <Tooltip
          label={queue ? "Hide queue" : "Queue"}
          shortcut={HOTKEYS["queue.toggle"].defaultHotkey}
        >
          <button
            type="button"
            aria-label={queue ? "Hide queue" : "Queue"}
            aria-pressed={queue}
            onClick={() => onView(queue ? "player" : "queue")}
            className={cn(
              "flex size-row items-center justify-center rounded-full",
              queue ? "bg-text/90 text-text-inverse" : "text-text/75",
            )}
          >
            <ListMusicIcon className="size-6" />
          </button>
        </Tooltip>
      </div>
      <span className="sr-only">{playing ? "Playing" : "Paused"}</span>
    </div>
  );
}

function PhonePlayer({ track }: { readonly track: Track }) {
  return (
    <>
      <Artwork
        url={track.artUrl}
        seed={track.albumId}
        className="aspect-square w-full rounded-phone-art shadow-now-playing-art-phone"
      />
      <div className="flex items-center justify-between gap-3 pt-11">
        <div className="flex min-w-0 flex-col gap-px">
          <span className="truncate font-sans text-lg leading-6.25 font-semibold tracking-snug text-text">
            {track.title}
          </span>
          <span className="truncate font-sans text-lg leading-6.25 text-text/60">
            <ArtistCredits item={track} />
          </span>
        </div>
        <div className="flex gap-3">
          <LikeButton
            track={track}
            className="size-7.5 bg-text/14"
            iconClassName="size-4"
            shortcut={HOTKEYS["player.like"].defaultHotkey}
          />
          <TrackMenu
            track={track}
            className="size-7.5 bg-text/14 hover:bg-text/20"
            trigger={<MoreHorizontalIcon className="size-4" />}
          />
        </div>
      </div>
      <RemotePill className="mt-4" />
      <Progress
        layout="stacked"
        remaining
        className="pt-6.5"
        timeClassName="font-sans text-xs/xs font-semibold text-text/50"
        fillClassName="bg-text/85"
        trackClassName="h-1.75 bg-text/22"
        thumbClassName="hidden"
      />
      <PhoneTransport className="px-9 pt-6.5" big />
      <div className="flex items-center gap-3 pt-8.5">
        <Volume
          className="grow [&>button]:text-text/60"
          sliderClassName="grow"
          fillClassName="bg-text/85"
        />
      </div>
      <div className="grow" />
    </>
  );
}

function PhoneQueue({ track }: { readonly track: Track }) {
  const player = usePlayer();
  const jam = useJoinedJam();

  return (
    <>
      <TrackHeader track={track} showLike={false} />
      {/* A Jam's queue plays in order, without shuffle or repeat. */}
      <div className={jam === null ? "flex gap-2 pt-5.5" : "hidden"}>
        <PillToggle
          label="Shuffle"
          pressed={player.shuffle}
          onClick={() => perform(player.setShuffle(!player.shuffle))}
        >
          <ShuffleGlyph />
        </PillToggle>
        <PillToggle
          label={player.repeat === "one" ? "Repeat one" : "Repeat"}
          pressed={player.repeat !== "off"}
          onClick={() => perform(player.setRepeat(NEXT_REPEAT[player.repeat]))}
        >
          <RepeatGlyph one={player.repeat === "one"} />
        </PillToggle>
      </div>
      <PhoneUpNext />
      <PhoneTransport className="justify-center gap-row-touch pt-1 pb-5.5" />
    </>
  );
}

function TrackHeader({ track, showLike }: { readonly track: Track; readonly showLike: boolean }) {
  return (
    <div className="flex items-center gap-3 px-2">
      <Artwork
        url={track.artUrl}
        seed={track.albumId}
        className="size-row-touch rounded-sm shadow-now-playing-thumb"
      />
      <div className="flex min-w-0 grow flex-col">
        <span className="truncate font-sans text-phone-body leading-5.5 font-semibold text-text">
          {track.title}
        </span>
        <span className="truncate font-sans text-phone-body leading-5.5 text-text/60">
          <ArtistCredits item={track} />
        </span>
      </div>
      {showLike ? (
        <LikeButton
          track={track}
          className="size-7.5 bg-text/14"
          iconClassName="size-4"
          shortcut={HOTKEYS["player.like"].defaultHotkey}
        />
      ) : null}
      <TrackMenu
        track={track}
        className="size-7.5 bg-text/14 hover:bg-text/20"
        trigger={<MoreHorizontalIcon className="size-4" />}
      />
    </div>
  );
}

function LyricsButton({
  offer,
  open,
  onClick,
}: {
  readonly offer: LyricsOffer;
  readonly open: boolean;
  readonly onClick: () => void;
}) {
  const button = lyricsButton(offer, open);

  return (
    <Tooltip label={button.label} shortcut={HOTKEYS["lyrics.toggle"].defaultHotkey}>
      <button
        type="button"
        aria-label={button.label}
        aria-pressed={open}
        disabled={button.disabled}
        onClick={onClick}
        className={cn(
          "flex size-row items-center justify-center rounded-full disabled:opacity-(--opacity-disabled)",
          open ? "bg-text/90 text-text-inverse" : "text-text/75",
        )}
      >
        {button.loading ? (
          <Spinner label="Looking for lyrics" className="size-6" />
        ) : (
          <MessageCircleIcon className="size-6" />
        )}
      </button>
    </Tooltip>
  );
}

function PlayOnButton({
  deviceName,
  showName,
}: {
  readonly deviceName: string;
  readonly showName: boolean;
}) {
  const { openPlayOn } = useUi();

  return (
    <button
      type="button"
      onClick={openPlayOn}
      className="flex flex-col items-center gap-0.75 rounded-sm text-text/75 outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      aria-label={`Play on another device. Now: ${deviceName}`}
    >
      <AirPlayGlyph />
      {showName ? (
        <span className="font-sans text-2xs leading-3.5 font-medium text-text/60">
          {deviceName}
        </span>
      ) : null}
    </button>
  );
}

function PhoneTransport({
  className,
  big = false,
}: {
  readonly className?: string;
  readonly big?: boolean;
}) {
  const player = usePlayer();
  const playing = player.status === "playing";

  return (
    <div className={cn("flex items-center justify-between", className)}>
      <button
        type="button"
        aria-label="Previous"
        onClick={() => perform(player.previous())}
        className="text-text"
      >
        <PhoneSkipGlyph direction="previous" className={big ? "h-7.5 w-11" : "h-6 w-8.5"} />
      </button>
      <button
        type="button"
        aria-label={playing ? "Pause" : "Play"}
        onClick={() => perform(player.togglePlay())}
        className="text-text"
      >
        {playing ? (
          <PhonePauseGlyph className={big ? "h-11 w-10" : "h-8.5 w-7.5"} />
        ) : (
          <PhonePlayGlyph className={big ? "h-11 w-10" : "h-8.5 w-7.5"} />
        )}
      </button>
      <button
        type="button"
        aria-label="Next"
        onClick={() => perform(player.next())}
        className="text-text"
      >
        <PhoneSkipGlyph direction="next" className={big ? "h-7.5 w-11" : "h-6 w-8.5"} />
      </button>
    </div>
  );
}

function PillToggle({
  label,
  pressed,
  onClick,
  children,
}: {
  readonly label: string;
  readonly pressed: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        "flex h-8.5 grow basis-0 items-center justify-center rounded-full",
        pressed ? "bg-text/90 text-dark-art" : "bg-text/14 text-text",
      )}
    >
      {children}
    </button>
  );
}

function PhoneUpNext() {
  const { queued, source } = useUpNext();
  const [reordering, setReordering] = useState(false);

  return (
    <div className="flex min-h-0 grow flex-col pt-5.5">
      <div className="flex items-start justify-between gap-3 px-2 pb-2">
        <span className="flex min-w-0 flex-col">
          <span className="font-sans text-phone-body leading-5.5 font-semibold text-text">
            Continue Playing
          </span>
          {source === null ? null : (
            <span className="truncate font-sans text-sm/sm text-text/55">From {source}</span>
          )}
        </span>
        <JamButton tone="glass" />
        {queued.length > 1 || reordering ? (
          <button
            type="button"
            aria-pressed={reordering}
            onClick={() => setReordering((on) => !on)}
            className="shrink-0 rounded-full bg-text/8 px-3.5 py-1.75 font-sans text-sm/xs font-medium text-text hover:bg-text/14"
          >
            {reordering ? "Done" : "Reorder"}
          </button>
        ) : null}
      </div>
      <div className="flex min-h-0 grow flex-col gap-4 overflow-y-auto overscroll-contain">
        <UpcomingQueue
          tone="glass"
          reorderMode={reordering}
          heading={null}
          empty={<p className="px-2 font-sans text-sm/sm text-text/60">Nothing after this song.</p>}
        />
      </div>
    </div>
  );
}
