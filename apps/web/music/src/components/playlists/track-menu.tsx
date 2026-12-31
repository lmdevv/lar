import { creditsOf } from "@lar-media/contracts/artist-credits";
import { useLatestPlayer } from "@lar-media/player/react";
import { ContextMenu } from "@lar-media/ui/components/context-menu";
import { Dialog, DialogContent, DialogFooter, DialogClose } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  menuPopupClassName,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useHotkeys } from "@tanstack/react-hotkeys";
import { useNavigate } from "@tanstack/react-router";
import { MoreHorizontalIcon, PlusIcon, SearchIcon } from "lucide-react";
import { useMemo, useState } from "react";
import type { ReactElement, ReactNode } from "react";
import { toast } from "sonner";

import { GuestLinkMenuItem } from "@/components/guests/guest-links";
import { Artwork } from "@/components/library/artwork";
import { useUi } from "@/components/shell/ui-state";
import { toastFailure } from "@/lib/action";
import { formatCount, formatDuration, formatQuality } from "@/lib/format";
import { HOTKEYS } from "@/lib/hotkeys";
import type { ArtistId, Playlist, Track, TrackId } from "@/lib/models";
import { useMusic } from "@/lib/platform";
import { addAllToPlaylist } from "@/lib/playlist-adds";
import { useCopyLink } from "@/lib/use-copy-link";
import { useLike } from "@/lib/use-like";
import { useOpenedOnce } from "@/lib/use-opened-once";
import { useWritablePlaylists } from "@/lib/use-writable-playlists";

/** Queue actions that report their result as a toast. */
export interface QueueActions {
  readonly playNext: (tracks: ReadonlyArray<Pick<Track, "id" | "title">>) => void;
  readonly addToQueue: (tracks: ReadonlyArray<Pick<Track, "id" | "title">>) => void;
}

/**
 * Adds songs to the end of the queue or right after the current song, with a toast. The actions
 * are stable and read the player when they run, so every row's menu doesn't re-render with it.
 */
export const useQueueActions = (): QueueActions => {
  const latestPlayer = useLatestPlayer();

  return useMemo((): QueueActions => {
    const add = async (tracks: ReadonlyArray<Pick<Track, "id" | "title">>, next: boolean) => {
      const label =
        tracks.length === 1 ? (tracks[0]?.title ?? "") : `${formatCount(tracks.length)} songs`;

      // In a Jam the host may have turned adding off: that refusal says so.
      const landed = await latestPlayer()
        .addToQueue(
          tracks.map((track) => track.id),
          next,
        )
        .catch((cause: unknown) => {
          toastFailure(cause);

          return null;
        });

      if (landed === null) return;

      if (landed) toast.success(next ? `${label} plays next` : `Added ${label} to the queue`);
      else toast.error(`Couldn't add ${label} to the queue. Try again.`);
    };

    return {
      playNext: (tracks) => void add(tracks, true),
      addToQueue: (tracks) => void add(tracks, false),
    };
  }, [latestPlayer]);
};

/** Adds songs to a playlist with a toast that names it. */
export const useAddToPlaylist = (): ((
  playlist: Pick<Playlist, "id" | "name">,
  tracks: ReadonlyArray<TrackId>,
) => void) => {
  const music = useMusic();

  return (playlist, tracks) => {
    addAllToPlaylist(music, playlist.id, tracks)
      .then(() => toast.success(`Added to ${playlist.name}`))
      .catch(toastFailure);
  };
};

function PlaylistSubmenu({ tracks }: { readonly tracks: ReadonlyArray<Track> }) {
  const playlists = useWritablePlaylists();
  const { openNewPlaylist } = useUi();
  const addToPlaylist = useAddToPlaylist();
  const [filter, setFilter] = useState("");

  const shown = (playlists ?? []).filter((playlist) =>
    playlist.name.toLowerCase().includes(filter.trim().toLowerCase()),
  );

  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>Add to playlist</DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        <label className="flex h-9 shrink-0 items-center gap-2 rounded-sm bg-surface px-2.5">
          <SearchIcon aria-hidden className="size-3.5 text-text-muted" />
          <input
            aria-label="Find a playlist"
            placeholder="Find a playlist"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            onKeyDown={(event) => event.stopPropagation()}
            className="min-w-0 grow bg-transparent font-sans text-sm/xs text-text outline-none placeholder:text-text-muted"
          />
        </label>
        <DropdownMenuItem
          onClick={() => openNewPlaylist(tracks.map((track) => track.id))}
          className="h-9 font-medium"
        >
          <PlusIcon aria-hidden />
          New playlist…
        </DropdownMenuItem>
        <DropdownMenuSeparator className="my-0.5" />
        {shown.map((playlist) => (
          <DropdownMenuItem
            key={playlist.id}
            className="h-row"
            onClick={() =>
              addToPlaylist(
                playlist,
                tracks.map((track) => track.id),
              )
            }
          >
            <Artwork
              url={playlist.artUrls[0] ?? null}
              seed={playlist.id}
              className="size-6 rounded-2xs"
            />
            <span className="grow truncate">{playlist.name}</span>
          </DropdownMenuItem>
        ))}
        {playlists !== undefined && shown.length === 0 ? (
          <p className="px-2.5 py-2 font-sans text-sm/xs text-text-muted">
            {playlists.length === 0 ? "No playlists yet." : "No playlist matches."}
          </p>
        ) : null}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

function FileInfoDialog({
  track,
  open,
  onOpenChange,
}: {
  readonly track: Track;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const rows: ReadonlyArray<readonly [string, string]> = [
    ["Title", track.title],
    ["Artist", track.artist],
    ["Album", track.album],
    [
      "Track",
      [
        track.discNumber === null ? null : `Disc ${track.discNumber}`,
        track.trackNumber === null ? null : `Track ${track.trackNumber}`,
      ]
        .filter((part) => part !== null)
        .join(" · ") || "—",
    ],
    ["Length", formatDuration(track.durationMs)],
    ["Format", formatQuality(track)],
    ["Codec", track.codec.toUpperCase()],
    ["Lossless", track.lossless ? "Yes" : "No"],
    [
      "Bitrate",
      track.bitrate === null ? "—" : `${formatCount(Math.round(track.bitrate / 1000))} kbps`,
    ],
    [
      "Sample rate",
      track.sampleRate === null ? "—" : `${(track.sampleRate / 1000).toFixed(1)} kHz`,
    ],
    ["Bit depth", track.bitDepth === null ? "—" : `${track.bitDepth}-bit`],
  ];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="File info" description={`${track.title} · ${track.artist}`}>
        <dl className="grid grid-cols-[--spacing(30)_1fr] gap-x-4 gap-y-2">
          {rows.map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="font-mono text-xs/sm tracking-mono text-text-muted uppercase">
                {label}
              </dt>
              <dd className="font-sans text-base/sm text-text">{value}</dd>
            </div>
          ))}
        </dl>
        <DialogFooter>
          <DialogClose render={<Button variant="solid" />}>Done</DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const hasExtra = (extra: ReactNode): boolean =>
  extra !== undefined && extra !== null && extra !== false;

/** Binds the track menu's keys on its popup, so they run only while that menu has focus. */
function TrackMenuKeys({
  popup,
  playNext,
  addToQueue,
  like,
}: {
  readonly popup: HTMLDivElement;
  readonly playNext: (() => void) | null;
  readonly addToQueue: (() => void) | null;
  readonly like: () => void;
}) {
  const bindings = [
    { hotkey: HOTKEYS["track-menu.play-next"], callback: playNext },
    { hotkey: HOTKEYS["track-menu.add-to-queue"], callback: addToQueue },
    { hotkey: HOTKEYS["track-menu.like"], callback: like },
  ];

  useHotkeys(
    bindings.flatMap(({ hotkey, callback }) => (callback === null ? [] : [{ hotkey, callback }])),
    // Listen on the popup directly so Base UI's menu onKeyDown does not swallow shortcut keys.
    { target: popup, capture: true },
  );

  return null;
}

/** "Go to artist" for one credited artist; for several, a submenu that names each. */
function GoToArtist({ track }: { readonly track: Track }) {
  const navigate = useNavigate();
  const credits = creditsOf(track);

  const open = (artistId: ArtistId) =>
    void navigate({ to: "/artists/$artistId", params: { artistId } });

  if (credits.length === 1) {
    return <DropdownMenuItem onClick={() => open(track.artistId)}>Go to artist</DropdownMenuItem>;
  }

  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>Go to artist</DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        {credits.map((credit) => (
          <DropdownMenuItem key={credit.artistId} onClick={() => open(credit.artistId)}>
            {credit.name}
          </DropdownMenuItem>
        ))}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

interface TrackMenuProps {
  readonly track: Track;
  readonly extra?: ReactNode;
  /** False for a song whose file is gone: the menu leaves out the queue actions. */
  readonly playable?: boolean;
  /**
   * True for a stand-in for a song in a library you can't read: nothing about the song is known,
   * so the menu has only `extra` (such as removing it from the playlist).
   */
  readonly withheld?: boolean;
}

function TrackMenuBody({
  track,
  extra,
  playable = true,
  withheld = false,
  onOpenInfo,
  popup,
  close,
}: TrackMenuProps & {
  readonly popup: HTMLDivElement | null;
  readonly close: () => void;
  readonly onOpenInfo: () => void;
}) {
  const navigate = useNavigate();
  const { playNext, addToQueue } = useQueueActions();
  const { liked, toggle } = useLike(track);
  const copyLink = useCopyLink();

  const closeAnd = (action: () => void) => () => {
    close();
    action();
  };

  return (
    <>
      {popup === null || withheld ? null : (
        <TrackMenuKeys
          popup={popup}
          playNext={playable ? closeAnd(() => playNext([track])) : null}
          addToQueue={playable ? closeAnd(() => addToQueue([track])) : null}
          like={closeAnd(() => void toggle())}
        />
      )}
      {playable ? (
        <>
          <DropdownMenuItem
            shortcut={HOTKEYS["track-menu.play-next"].defaultHotkey}
            onClick={() => playNext([track])}
          >
            Play next
          </DropdownMenuItem>
          <DropdownMenuItem
            shortcut={HOTKEYS["track-menu.add-to-queue"].defaultHotkey}
            onClick={() => addToQueue([track])}
          >
            Add to queue
          </DropdownMenuItem>
          <DropdownMenuSeparator />
        </>
      ) : null}
      {withheld ? (
        extra
      ) : (
        <>
          <PlaylistSubmenu tracks={[track]} />
          <DropdownMenuItem
            shortcut={HOTKEYS["track-menu.like"].defaultHotkey}
            onClick={() => void toggle()}
          >
            {liked ? "Unlike" : "Like"}
          </DropdownMenuItem>
          {hasExtra(extra) ? (
            <>
              <DropdownMenuSeparator className="last:hidden" />
              {extra}
            </>
          ) : null}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onClick={() =>
              void navigate({ to: "/albums/$albumId", params: { albumId: track.albumId } })
            }
          >
            Go to album
          </DropdownMenuItem>
          <GoToArtist track={track} />
          <DropdownMenuItem onClick={() => copyLink({ kind: "track", id: track.id })}>
            Copy link
          </DropdownMenuItem>
          {playable ? (
            <GuestLinkMenuItem
              name={track.title}
              target={{
                kind: "item",
                item: { domain: "music", ref: { type: "track", id: track.id } },
              }}
            />
          ) : null}
          <DropdownMenuItem onClick={onOpenInfo}>File info</DropdownMenuItem>
        </>
      )}
    </>
  );
}

type TrackTrigger =
  | { readonly children: ReactElement }
  | { readonly trigger?: ReactNode; readonly align?: "start" | "end"; readonly className?: string };

/** A context menu on the supplied row, or a More button. Both offer the same song actions. */
export function TrackMenu(props: TrackMenuProps & TrackTrigger) {
  const { track, extra, playable = true, withheld = false } = props;
  const [info, setInfo] = useState(false);
  const infoMounted = useOpenedOnce(info);
  const [open, setOpen] = useState(false);
  const [popup, setPopup] = useState<HTMLDivElement | null>(null);

  if (withheld && !hasExtra(extra)) return "children" in props ? props.children : null;

  const content = (
    <TrackMenuBody
      track={track}
      extra={extra}
      playable={playable}
      withheld={withheld}
      onOpenInfo={() => setInfo(true)}
      popup={open ? popup : null}
      close={() => setOpen(false)}
    />
  );

  return (
    <>
      {"children" in props ? (
        <ContextMenu
          render={props.children}
          open={open}
          onOpenChange={setOpen}
          popupRef={setPopup}
          popupClassName={menuPopupClassName}
          content={content}
        />
      ) : (
        <DropdownMenu open={open} onOpenChange={setOpen}>
          <DropdownMenuTrigger
            aria-label={`More actions for ${track.title}`}
            onClick={(event) => event.stopPropagation()}
            className={cn(
              "flex size-9 shrink-0 items-center justify-center rounded-full text-text outline-none hover:bg-border/60 focus-visible:ring-2 focus-visible:ring-ring/50 data-popup-open:bg-border/60",
              props.className,
            )}
          >
            {props.trigger ?? <MoreHorizontalIcon className="size-5" />}
          </DropdownMenuTrigger>
          <DropdownMenuContent ref={setPopup} align={props.align ?? "end"}>
            {content}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {infoMounted ? <FileInfoDialog track={track} open={info} onOpenChange={setInfo} /> : null}
    </>
  );
}
