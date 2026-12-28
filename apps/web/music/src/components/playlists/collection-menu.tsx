import type { AlbumCard, ArtistCard, Playlist, Track } from "@/lib/models";
import { mixId } from "@lar-media/player/home-shelves";
import type { Mix } from "@lar-media/player/home-shelves";
import { ContextMenu } from "@lar-media/ui/components/context-menu";
import { useAllPages } from "@lar-media/ui/lib/pages";
import type { PageOpts, PagedQuery } from "@lar-media/ui/lib/pages";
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
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { shortcutOptions, unlessYielding } from "@lar-media/ui/lib/focus-policy";
import { useHotkey } from "@tanstack/react-hotkeys";
import { MoreHorizontalIcon, PlusIcon } from "lucide-react";
import { useRef, useState } from "react";
import type { ReactNode } from "react";

import { GuestLinkMenuItem } from "@/components/guests/guest-links";
import { Artwork } from "@/components/library/artwork";
import { PlayOnMenu } from "@/components/player/play-on-menu";
import { useUi } from "@/components/shell/ui-state";
import { HOTKEYS } from "@/lib/hotkeys";
import { artistMix } from "@/lib/mix";
import { PAGE_ROWS } from "@/lib/pages";
import { useMusic, useQueryState } from "@/lib/platform";
import { playableTracks } from "@/lib/playlist-entries";
import { useCopyLink } from "@/lib/use-copy-link";
import type { LinkTarget } from "@/lib/use-copy-link";
import { useMixPlayer } from "@/lib/use-mix-player";
import { useOpenedOnce } from "@/lib/use-opened-once";
import { useWritablePlaylists } from "@/lib/use-writable-playlists";

import { PlaylistDialogs, PlaylistMenuItems } from "./playlist-actions";
import type { PlaylistDialog } from "./playlist-actions";
import { useAddToPlaylist, useQueueActions } from "./track-menu";

const hasExtra = (extra: ReactNode): boolean =>
  extra !== undefined && extra !== null && extra !== false;

const useLoadedRows = <Args, Row>(
  query: PagedQuery<Args, Row>,
  argsAt: (paginationOpts: PageOpts) => Args,
): ReadonlyArray<Row> | undefined => {
  const paged = useAllPages(query, argsAt, PAGE_ROWS);

  return paged.status === "ready" && paged.next.kind === "done" ? paged.rows : undefined;
};

function MixMenuItem({ mix, disabled }: { readonly mix: Mix; readonly disabled: boolean }) {
  const { reading, playMixFromMenu } = useMixPlayer();
  const loading = reading === mixId(mix);

  return (
    <DropdownMenuItem
      disabled={disabled || reading !== null}
      aria-busy={loading ? true : undefined}
      onClick={() => playMixFromMenu(mix)}
    >
      Play mix
      {loading ? <Spinner className="ml-auto" /> : null}
    </DropdownMenuItem>
  );
}

interface CollectionMenuBodyProps {
  /** An incomplete or failed query gives `undefined`, disabling actions that need every song. */
  readonly tracks: ReadonlyArray<Track> | undefined;
  /** What "Copy link" links to; left out when absent. */
  readonly link?: LinkTarget | undefined;
  /** What "Play mix" plays; left out when absent. */
  readonly mix?: Mix | undefined;
  readonly extra?: ReactNode;
}

function CollectionMenuBody({ tracks, link, mix, extra }: CollectionMenuBodyProps) {
  const { playNext, addToQueue } = useQueueActions();
  const { openNewPlaylist } = useUi();
  const playlists = useWritablePlaylists();
  const copyLink = useCopyLink();
  const addToPlaylist = useAddToPlaylist();
  const list = tracks ?? [];
  const empty = list.length === 0;
  const ids = list.map((track) => track.id);

  return (
    <>
      <DropdownMenuItem disabled={empty} onClick={() => playNext(list)}>
        Play next
      </DropdownMenuItem>
      <DropdownMenuItem disabled={empty} onClick={() => addToQueue(list)}>
        Add to queue
      </DropdownMenuItem>
      {mix === undefined ? null : <MixMenuItem mix={mix} disabled={empty} />}
      <DropdownMenuSeparator />
      <DropdownMenuSub>
        <DropdownMenuSubTrigger disabled={empty}>Add to playlist</DropdownMenuSubTrigger>
        <DropdownMenuSubContent>
          <DropdownMenuItem onClick={() => openNewPlaylist(ids)} className="h-9 font-medium">
            <PlusIcon aria-hidden />
            New playlist…
          </DropdownMenuItem>
          {(playlists ?? []).length > 0 ? <DropdownMenuSeparator className="my-0.5" /> : null}
          {(playlists ?? []).map((playlist) => (
            <DropdownMenuItem
              key={playlist.id}
              className="h-row"
              onClick={() => addToPlaylist(playlist, ids)}
            >
              <Artwork
                url={playlist.artUrls[0] ?? null}
                seed={playlist.id}
                className="size-6 rounded-2xs"
              />
              <span className="grow truncate">{playlist.name}</span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      {link === undefined ? null : (
        <DropdownMenuItem onClick={() => copyLink(link)}>Copy link</DropdownMenuItem>
      )}
      {hasExtra(extra) ? (
        <>
          <DropdownMenuSeparator className="last:hidden" />
          {extra}
        </>
      ) : null}
    </>
  );
}

/**
 * The "…" menu for a whole album, artist, or playlist: queue it, play its `mix`, add it to a
 * playlist, copy a link to it, plus any screen-specific `extra` items such as rename or delete. Its
 * key opens it as Enter on its button would, with focus on the first item.
 */
export function CollectionMenu({
  tracks,
  label,
  link,
  mix,
  extra,
  className,
  trigger,
}: CollectionMenuBodyProps & {
  readonly tracks: ReadonlyArray<Track>;
  readonly label: string;
  readonly className?: string;
  readonly trigger?: ReactNode;
}) {
  const { nowPlaying } = useUi();
  const button = useRef<HTMLButtonElement>(null);

  useHotkey(
    HOTKEYS["collection.menu"],
    (event) => {
      const shown = button.current;

      if (shown === null) return;

      unlessYielding(() => {
        // A click without pointer detail is how Base UI recognizes a keyboard press.
        shown.focus();
        shown.click();
      })(event);
    },
    { ...shortcutOptions, enabled: nowPlaying === null },
  );

  return (
    <DropdownMenu>
      <Tooltip label="More actions" shortcut={HOTKEYS["collection.menu"].defaultHotkey}>
        <DropdownMenuTrigger
          ref={button}
          aria-label={`More actions for ${label}`}
          className={cn(
            "flex size-10 shrink-0 items-center justify-center rounded-full border border-border text-text outline-none hover:bg-surface focus-visible:ring-2 focus-visible:ring-ring/50 data-popup-open:bg-surface",
            className,
          )}
        >
          {trigger ?? <MoreHorizontalIcon className="size-4.5" />}
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent align="start">
        <CollectionMenuBody tracks={tracks} link={link} mix={mix} extra={extra} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function AlbumMenuBody({ album }: { readonly album: Pick<AlbumCard, "id" | "title"> }) {
  const music = useMusic();

  const tracks = useLoadedRows(music.albums.tracks, (paginationOpts) => ({
    albumId: album.id,
    paginationOpts,
  }));

  return (
    <CollectionMenuBody
      tracks={tracks}
      link={{ kind: "album", id: album.id }}
      extra={
        <>
          <GuestLinkMenuItem
            name={album.title}
            target={{
              kind: "item",
              item: { domain: "music", ref: { type: "album", id: album.id } },
            }}
          />
          <PlayOnMenu item={{ domain: "music", ref: { type: "album", id: album.id } }} />
        </>
      }
    />
  );
}

/**
 * Wraps an album card or tile in a context menu matching the album header's {@link CollectionMenu}.
 * Subscribes to the album's tracks only while open.
 */
export function AlbumContextMenu({
  album,
  children,
}: {
  readonly album: Pick<AlbumCard, "id" | "title">;
  readonly children: ReactNode;
}) {
  return (
    <ContextMenu content={<AlbumMenuBody album={album} />} popupClassName={menuPopupClassName}>
      {children}
    </ContextMenu>
  );
}

function ArtistMenuBody({ artist }: { readonly artist: Pick<ArtistCard, "id" | "name"> }) {
  const detail = useQueryState(useMusic().artists.get, { artistId: artist.id });
  const tracks = detail.status === "success" ? detail.data.topTracks : undefined;

  return (
    <CollectionMenuBody
      tracks={tracks}
      link={{ kind: "artist", id: artist.id }}
      mix={artistMix(artist)}
    />
  );
}

/**
 * Wraps an artist card or row in a context menu matching the artist header's {@link CollectionMenu}.
 * Loads the artist's top songs only while open.
 */
export function ArtistContextMenu({
  artist,
  children,
}: {
  readonly artist: Pick<ArtistCard, "id" | "name">;
  readonly children: ReactNode;
}) {
  return (
    <ContextMenu content={<ArtistMenuBody artist={artist} />} popupClassName={menuPopupClassName}>
      {children}
    </ContextMenu>
  );
}

function PlaylistMenuBody({
  playlist,
  onOpenDialog,
}: {
  readonly playlist: Playlist;
  readonly onOpenDialog: (dialog: PlaylistDialog) => void;
}) {
  const music = useMusic();

  const items = useLoadedRows(music.playlists.items, (paginationOpts) => ({
    playlistId: playlist.id,
    paginationOpts,
  }));

  const tracks = items === undefined ? undefined : playableTracks(items);

  return (
    <CollectionMenuBody
      tracks={tracks}
      link={{ kind: "playlist", id: playlist.id }}
      extra={<PlaylistMenuItems playlist={playlist} open={onOpenDialog} />}
    />
  );
}

/**
 * Wraps a playlist row, card, or sidebar item in a context menu matching the playlist header's
 * {@link CollectionMenu}. Loads the playlist's playable tracks only while open and keeps the
 * playlist dialogs mounted outside the menu portal.
 */
export function PlaylistContextMenu({
  playlist,
  children,
}: {
  readonly playlist: Playlist;
  readonly children: ReactNode;
}) {
  const [dialog, setDialog] = useState<PlaylistDialog | null>(null);
  const dialogMounted = useOpenedOnce(dialog !== null);

  return (
    <>
      <ContextMenu
        content={<PlaylistMenuBody playlist={playlist} onOpenDialog={setDialog} />}
        popupClassName={menuPopupClassName}
      >
        {children}
      </ContextMenu>
      {dialogMounted ? (
        <PlaylistDialogs playlist={playlist} dialog={dialog} setDialog={setDialog} />
      ) : null}
    </>
  );
}

const likedPage = (paginationOpts: PageOpts) => ({ paginationOpts });

function LikedMenuBody() {
  const tracks = useLoadedRows(useMusic().likes.list, likedPage);

  return <CollectionMenuBody tracks={tracks} />;
}

/**
 * Wraps a Liked songs entry in a context menu matching the Liked songs header's
 * {@link CollectionMenu}. Loads liked songs only while open.
 */
export function LikedContextMenu({ children }: { readonly children: ReactNode }) {
  return (
    <ContextMenu content={<LikedMenuBody />} popupClassName={menuPopupClassName}>
      {children}
    </ContextMenu>
  );
}
