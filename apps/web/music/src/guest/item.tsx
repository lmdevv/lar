import type { PlaybackController } from "@lar-media/player/playback-controller";
import { useGuestPlayer, useGuestPosition } from "@lar-media/player/guest-react";
import type { GuestTrack } from "@lar-media/player/guest-react";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import type { QueryState } from "@lar-media/sdk/react";
import { GuestRead } from "@lar-media/ui/components/guest-share";
import { useAllPages } from "@lar-media/ui/lib/pages";
import type { Paged } from "@lar-media/ui/lib/pages";
import { PauseIcon, PlayIcon, SkipBackIcon, SkipForwardIcon } from "lucide-react";
import { useCallback, useMemo, useState } from "react";

import { AlbumView } from "@/components/library/album-view";
import { ArtistCredits } from "@/components/library/artist-credits";
import { Artwork } from "@/components/library/artwork";
import { ListPlayerProvider } from "@/components/library/list-player";
import type { ListPlayer } from "@/components/library/list-player";
import { glassClassName } from "@/components/shell/phone-chrome";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { MEDIA_BASE_URL } from "@/env";
import { formatDuration, formatQuality } from "@/lib/format";
import type { AlbumFacts } from "@/lib/models";
import { startPlay } from "@/lib/start-play";
import { cn } from "@/lib/utils";
import { useSignOut } from "@/session/session";
import { guestPages } from "./pages";

type Item = Parameters<PlatformSdk["music"]["playback"]["get"]>[0]["item"];

type Share = { readonly sharedBy: string; readonly expiresAt: number };

/**
 * A shell-free share whose reads and playback stay within the link's target: the album page a
 * household member sees, with the link's songs and none of the household's controls. A song link
 * shows its album's header with that one song.
 */
export function GuestItem({ item, ...share }: Share & { readonly item: Item }) {
  const platform = usePlatform();
  const result = usePlatformQuery(platform.music.playback.get, { item });

  return (
    <GuestRead pages={guestPages} state={result}>
      {(detail) =>
        detail.kind === "album" ? (
          <GuestAlbumSongs detail={detail} {...share} />
        ) : (
          <GuestAlbum key={detail.track.id} detail={detail} tracks={[detail.track]} {...share} />
        )
      }
    </GuestRead>
  );
}

const wholeList = <Row,>(paged: Paged<Row>): QueryState<ReadonlyArray<Row>> => {
  if (paged.status === "failed") return { status: "error", error: paged.error, retry: paged.retry };

  if (paged.status === "loading") return { status: "loading" };

  if (paged.next.kind === "failed")
    return { status: "error", error: paged.next.error, retry: paged.next.retry };

  return paged.next.kind === "done"
    ? { status: "success", data: paged.rows }
    : { status: "loading" };
};

/** An album link: every song on it the guest may play, read in full before the page shows. */
function GuestAlbumSongs({ detail, ...share }: Share & { readonly detail: AlbumFacts }) {
  const platform = usePlatform();

  const songs = useAllPages(platform.music.playback.tracks, (paginationOpts) => ({
    albumId: detail.album.id,
    paginationOpts,
  }));

  return (
    <GuestRead pages={guestPages} state={wholeList(songs)}>
      {(tracks) => (
        <GuestAlbum
          key={tracks.map((track) => track.id).join(":")}
          detail={detail}
          tracks={tracks}
          {...share}
        />
      )}
    </GuestRead>
  );
}

function GuestAlbum({
  detail,
  tracks,
  sharedBy,
  expiresAt,
}: Share & { readonly detail: AlbumFacts; readonly tracks: ReadonlyArray<GuestTrack> }) {
  const { controller, state, queue } = useGuestPlayer(tracks, MEDIA_BASE_URL);
  const { current, engineStatus } = state;

  const play = useCallback<ListPlayer["play"]>(
    async (source, options) => startPlay(() => controller, source, options),
    [controller],
  );

  const playing = useMemo(
    () => ({ trackId: current, status: engineStatus }),
    [current, engineStatus],
  );

  const at = queue.entries.findIndex((entry) => entry.itemId === current);

  return (
    <ListPlayerProvider play={play} playing={playing}>
      <div className="flex h-dvh flex-col bg-bg font-sans text-text">
        <main className="min-h-0 grow overflow-y-auto pb-12">
          <ShareBar
            sharedBy={sharedBy}
            expiresAt={expiresAt}
            className="hidden justify-end gap-4 px-12 pt-6 lg:flex"
          />
          <AlbumView
            detail={detail}
            tracks={tracks}
            artistLinks={false}
            controls={{
              phoneBar: <ShareBar sharedBy={sharedBy} expiresAt={expiresAt} className="grow" />,
            }}
          />
        </main>
        <GuestPlayerBar
          controller={controller}
          track={queue.entries[at]?.track}
          playing={engineStatus === "playing" || engineStatus === "buffering"}
          last={at === queue.entries.length - 1}
          error={state.error}
        />
      </div>
    </ListPlayerProvider>
  );
}

/** Who shared the link and when it stops working, beside the button that leaves it. */
function ShareBar({ sharedBy, expiresAt, className }: Share & { readonly className: string }) {
  const leave = useSignOut();

  const ends = new Date(expiresAt).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });

  return (
    <div className={cn("flex items-center justify-between gap-4", className)}>
      <p className="min-w-0 text-sm/xs text-text-muted">
        Shared by {sharedBy} · Ends {ends}
      </p>
      <Button
        variant="secondary"
        size="sm"
        className={cn("max-lg:h-11 max-lg:px-4", glassClassName, "lg:border-0 lg:bg-surface")}
        onClick={() => {
          void leave().catch(() => undefined);
        }}
      >
        Leave
      </Button>
    </div>
  );
}

const roundIcon =
  "flex shrink-0 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-(--opacity-disabled)";

/**
 * The share's player, drawn as the household's player bar: the song on the left, Previous, Play
 * or Pause, Next, and the seek bar in the middle, and its quality on the right. On a phone the seek
 * bar takes its own line under the song.
 */
function GuestPlayerBar({
  controller,
  track,
  playing,
  last,
  error,
}: {
  readonly controller: PlaybackController;
  readonly track: GuestTrack | undefined;
  readonly playing: boolean;
  /** Whether the song is the last one the queue plays, with nothing to skip to. */
  readonly last: boolean;
  readonly error: string | null;
}) {
  if (track === undefined) return null;

  return (
    <section
      aria-label="Player"
      className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-t border-border bg-bg px-4 pt-3 pb-safe-bottom lg:h-20 lg:flex-nowrap lg:gap-6 lg:px-6 lg:pb-0 dark:border-transparent dark:bg-dark-canvas"
    >
      <div className="flex min-w-0 grow basis-0 items-center gap-3 lg:w-80 lg:shrink-0 lg:grow-0 lg:basis-auto">
        <Artwork url={track.artUrl} seed={track.albumId} className="size-12 rounded-sm" />
        <div className="flex min-w-0 grow flex-col gap-0.5">
          <span aria-live="polite" className="truncate text-base/sm font-semibold text-text">
            {track.title}
          </span>
          {error === null ? (
            <span className="truncate text-sm/xs text-text-muted">
              <ArtistCredits item={track} links={false} />
            </span>
          ) : (
            <output className="truncate text-sm/xs text-danger">{error}</output>
          )}
        </div>
      </div>
      <div className="contents lg:flex lg:min-w-0 lg:grow lg:flex-col lg:items-center lg:gap-1.5">
        <div className="flex items-center gap-5">
          <button
            type="button"
            aria-label="Previous"
            onClick={() => void controller.previous()}
            className={cn(roundIcon, "text-text hover:opacity-80")}
          >
            <SkipBackIcon className="size-5" fill="currentColor" />
          </button>
          <button
            type="button"
            aria-label={playing ? "Pause" : "Play"}
            onClick={() => void controller.togglePlay()}
            className={cn(roundIcon, "size-10 bg-text text-text-inverse hover:scale-105")}
          >
            {playing ? (
              <PauseIcon className="size-4" fill="currentColor" strokeWidth={0} />
            ) : (
              <PlayIcon className="size-4 translate-x-px" fill="currentColor" strokeWidth={0} />
            )}
          </button>
          <button
            type="button"
            aria-label="Next"
            disabled={last}
            onClick={() => void controller.next()}
            className={cn(roundIcon, "text-text hover:opacity-80")}
          >
            <SkipForwardIcon className="size-5" fill="currentColor" />
          </button>
        </div>
        <GuestProgress
          controller={controller}
          track={track}
          className="order-last basis-full lg:order-none lg:max-w-130 lg:basis-auto"
        />
      </div>
      <div className="hidden w-80 shrink-0 items-center justify-end lg:flex">
        <Badge tone="accent">{formatQuality(track)}</Badge>
      </div>
    </section>
  );
}

/** The seek bar between the elapsed and total times; dragging previews and seeks on release. */
function GuestProgress({
  controller,
  track,
  className,
}: {
  readonly controller: PlaybackController;
  readonly track: GuestTrack;
  readonly className: string;
}) {
  const itemId = track.id;
  const duration = track.durationMs;
  const position = useGuestPosition(controller, itemId);

  const [dragging, setDragging] = useState<{
    readonly itemId: GuestTrack["id"];
    readonly position: number;
  } | null>(null);

  const shown = Math.min(dragging?.itemId === itemId ? dragging.position : position, duration);
  const time = "w-9 shrink-0 font-mono text-xs/xs text-text-muted";

  return (
    <div className={cn("flex w-full items-center gap-2.5", className)}>
      <span className={cn(time, "text-right")}>{formatDuration(shown)}</span>
      <Slider
        aria-label="Seek"
        min={0}
        max={Math.max(duration, 1)}
        step={1000}
        value={shown}
        disabled={duration === 0}
        onValueChange={(value) => setDragging({ itemId, position: value })}
        onValueCommitted={(value) => {
          setDragging(null);

          if (controller.getSnapshot().current === itemId) controller.seek(value);
        }}
      />
      <span className={time}>{formatDuration(duration)}</span>
    </div>
  );
}
