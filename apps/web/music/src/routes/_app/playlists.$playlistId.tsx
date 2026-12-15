import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { PageOpts } from "@lar-media/ui/lib/pages";
import { createFileRoute } from "@tanstack/react-router";
import type { ErrorComponentProps } from "@tanstack/react-router";
import { PlusIcon, SearchIcon, UsersIcon } from "lucide-react";
import { useCallback, useDeferredValue, useMemo, useState } from "react";
import { toast } from "sonner";

import { DetailError } from "@/components/route-error";
import type { MissingCopy } from "@/components/route-error";
import { ArtistCredits } from "@/components/library/artist-credits";
import { Artwork } from "@/components/library/artwork";
import {
  CollectionHeader,
  CollectionHeaderSkeleton,
  householdControls,
} from "@/components/library/collection-header";
import { useReorder } from "@/components/library/reorder";
import { TrackList, TrackListSkeleton, householdRows } from "@/components/library/track-list";
import {
  PlaylistDialogs,
  PlaylistMenuItems,
  useCanShare,
} from "@/components/playlists/playlist-actions";
import type { PlaylistDialog } from "@/components/playlists/playlist-actions";
import { TrackMenu, useAddToPlaylist } from "@/components/playlists/track-menu";
import { toastFailure } from "@/lib/action";
import { artSrc } from "@/lib/art-src";
import { entryTrack, playableTracks } from "@/lib/playlist-entries";
import { formatAgo, formatDuration, formatTotal, plural } from "@/lib/format";
import { asPlaylistId } from "@/lib/models";
import type { Playlist, PlaylistEntry, PlaylistId, PlaylistItemId, Track } from "@/lib/models";
import { preloadAllRows, useAllRows } from "@/lib/pages";
import { canEditPlaylistItems } from "@/lib/permissions";
import { useMusic, useRead } from "@/lib/platform";

type UnavailableReason = NonNullable<PlaylistEntry["reason"]>;

const MISSING: MissingCopy = {
  title: "You can't open this playlist",
  description:
    "It was deleted, it isn't shared with you, or the link is wrong. Ask the person who sent it to share it with you.",
  back: { to: "/playlists", label: "Back to playlists" },
};

/** The arguments of each page of a playlist's entries, shared by the loader and the page. */
const itemsOf = (playlistId: PlaylistId) => (paginationOpts: PageOpts) => ({
  playlistId,
  paginationOpts,
});

export const Route = createFileRoute("/_app/playlists/$playlistId")({
  params: {
    parse: (params) => ({ playlistId: asPlaylistId(params.playlistId) }),
    stringify: (params) => ({ playlistId: params.playlistId }),
  },
  loader: async ({ context: { platform }, params: { playlistId } }) => {
    await Promise.all([
      platform.music.playlists.get.preload({ playlistId }),
      preloadAllRows(platform.music.playlists.items, itemsOf(playlistId)),
    ]);
  },
  pendingComponent: PlaylistSkeleton,
  component: PlaylistPage,
  errorComponent: PlaylistError,
});

function PlaylistSkeleton() {
  return (
    <div className="flex flex-col gap-8 px-5 pt-safe-top-sm lg:px-12 lg:pt-row">
      <CollectionHeaderSkeleton />
      <TrackListSkeleton header />
    </div>
  );
}

const REASONS: Readonly<Record<UnavailableReason, string>> = {
  missing: "Unavailable",
  no_access: "No access",
};

function PlaylistCover({
  playlist,
  className,
}: {
  readonly playlist: Playlist;
  readonly className: string;
}) {
  if (playlist.trackCount === 0)
    return <div aria-hidden className={cn("shrink-0 rounded-md bg-surface", className)} />;

  if (playlist.artUrls.length >= 4) {
    return (
      <div
        aria-hidden
        className={cn("grid shrink-0 grid-cols-2 overflow-hidden rounded-md", className)}
      >
        {playlist.artUrls.slice(0, 4).map((url) => (
          <img key={url} src={artSrc(url)} alt="" className="size-full object-cover" />
        ))}
      </div>
    );
  }

  return (
    <Artwork
      url={playlist.artUrls[0] ?? null}
      seed={playlist.id}
      className={cn("rounded-md", className)}
    />
  );
}

const sharingLabel = (playlist: Playlist): string | null => {
  if (playlist.access === "collaborator") return "Collaborative";

  if (playlist.visibility === "shared") return "Shared by link";

  return playlist.sharedWithPeople ? "Shared" : null;
};

const useBylines = (
  playlist: Playlist,
  items: ReadonlyArray<PlaylistEntry>,
): ((index: number) => string | null) | undefined => {
  const ownerId = playlist.owner?.id;

  return useMemo(() => {
    const mixed = items.some((item) => item.addedBy !== null && item.addedBy.id !== ownerId);

    return mixed
      ? (index: number) => {
          const addedBy = items[index]?.addedBy;

          return addedBy === null || addedBy === undefined ? null : `Added by ${addedBy.name}`;
        }
      : undefined;
  }, [items, ownerId]);
};

function PlaylistPage() {
  const { playlistId } = Route.useParams();
  const music = useMusic();
  const playlist = useRead(music.playlists.get, { playlistId });

  const items = useAllRows(music.playlists.items, itemsOf(playlistId));

  if (playlist === undefined || items === undefined) return <PlaylistSkeleton />;

  return <PlaylistView playlist={playlist} items={items} />;
}

function PlaylistView({
  playlist,
  items,
}: {
  readonly playlist: Playlist;
  readonly items: ReadonlyArray<PlaylistEntry>;
}) {
  const [dialog, setDialog] = useState<PlaylistDialog | null>(null);
  const canShare = useCanShare(playlist);
  const playable = playableTracks(items);
  const owner = playlist.owner?.name ?? "Someone who left";
  const badge = sharingLabel(playlist);

  const eyebrow = [
    "Playlist",
    plural(playlist.trackCount, "song"),
    playlist.trackCount > 0 ? formatTotal(playlist.durationMs) : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");

  return (
    <div className="flex flex-col gap-8 px-5 pt-safe-top-sm lg:px-12 lg:pt-row">
      <CollectionHeader
        cover={<PlaylistCover playlist={playlist} className="size-58 shadow-cover" />}
        phoneCover={<PlaylistCover playlist={playlist} className="size-67.5 rounded-lg" />}
        eyebrow={eyebrow}
        title={playlist.name}
        subtitle={
          <span className="text-text-muted">
            {playlist.description ?? `${owner} · updated ${formatAgo(playlist.updatedAt)}`}
          </span>
        }
        phoneSubtitle={owner}
        phoneMeta={`${plural(playlist.trackCount, "song")} · updated ${formatAgo(playlist.updatedAt)}`}
        tracks={playable}
        badge={badge === null ? null : <Badge tone="surface">{badge}</Badge>}
        {...householdControls({
          tracks: playable,
          label: playlist.name,
          link: { kind: "playlist", id: playlist.id },
          extra: <PlaylistMenuItems playlist={playlist} open={setDialog} />,
          share: canShare ? (
            <Button variant="secondary" className="pl-4" onClick={() => setDialog("share")}>
              <UsersIcon />
              Share
            </Button>
          ) : null,
        })}
      />
      <PlaylistSongs playlist={playlist} items={items} />
      <PlaylistDialogs playlist={playlist} dialog={dialog} setDialog={setDialog} />
    </div>
  );
}

function PlaylistSongs({
  playlist,
  items,
}: {
  readonly playlist: Playlist;
  readonly items: ReadonlyArray<PlaylistEntry>;
}) {
  const music = useMusic();
  const remove = music.playlists.removeItem;
  const move = music.playlists.moveItem;
  const [reordering, setReordering] = useState(false);
  const canEdit = canEditPlaylistItems(playlist.access);
  const byline = useBylines(playlist, items);

  const reorder = useReorder<PlaylistItemId>(
    items.map((item) => item.itemId),
    null,
    async (itemId, afterItemId) => {
      try {
        await move(
          afterItemId === null
            ? { playlistId: playlist.id, itemId }
            : { playlistId: playlist.id, itemId, afterItemId },
        );
      } catch (cause) {
        toastFailure(cause);
        throw cause;
      }
    },
  );

  const tracks = useMemo(() => items.map(entryTrack), [items]);

  const withheld = useCallback((index: number) => items[index]?.track === null, [items]);

  const rowKey = useCallback(
    (index: number) => items[index]?.itemId ?? `missing-${String(index)}`,
    [items],
  );

  const unavailable = useCallback(
    (index: number) => {
      const reason = items[index]?.reason ?? null;

      return reason === null ? null : REASONS[reason];
    },
    [items],
  );

  const menuExtra = useCallback(
    (track: Track, index: number) => {
      const item = items[index];

      return item === undefined || !canEdit ? null : (
        <DropdownMenuItem
          onClick={() =>
            void remove({ playlistId: playlist.id, itemId: item.itemId })
              .then(() => toast.success(`Removed ${track.title} from ${playlist.name}`))
              .catch(toastFailure)
          }
        >
          Remove from this playlist
        </DropdownMenuItem>
      );
    },
    [items, canEdit, remove, playlist.id, playlist.name],
  );

  if (items.length === 0) {
    return canEdit ? (
      <EmptyPlaylist playlist={playlist} />
    ) : (
      <p className="font-sans text-md/md text-text-muted">No songs in this playlist yet.</p>
    );
  }

  return (
    <>
      {canEdit && items.length > 1 ? (
        <div className="-mb-4 flex justify-end lg:hidden">
          <Button
            variant="secondary"
            size="sm"
            aria-pressed={reordering}
            onClick={() => setReordering((on) => !on)}
          >
            {reordering ? "Done" : "Reorder"}
          </Button>
        </div>
      ) : null}
      <TrackList
        tracks={tracks}
        withheld={withheld}
        variant="list"
        unavailable={unavailable}
        byline={byline}
        reorder={canEdit ? { reorder, mode: reordering ? "buttons" : "drag" } : undefined}
        label={`Songs in ${playlist.name}`}
        rowActions={householdRows}
        menuExtra={menuExtra}
        rowKey={rowKey}
      />
    </>
  );
}

function EmptyPlaylist({ playlist }: { readonly playlist: Playlist }) {
  const [query, setQuery] = useState("");
  const deferred = useDeferredValue(query.trim());

  return (
    <section className="flex flex-col gap-4 border-t border-border pt-8">
      <div className="flex flex-col gap-1">
        <h2 className="font-sans text-lg/lg font-semibold tracking-tight text-text">
          Let's find something for this playlist
        </h2>
        <p className="font-sans text-base/sm text-text-muted">
          Use “Add to playlist” from any song's menu, or search below.
        </p>
      </div>
      <Input
        type="search"
        aria-label="Search your library to add songs"
        placeholder="Search your library to add songs"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        fieldClassName="max-w-120"
        start={<SearchIcon aria-hidden />}
      />
      {deferred.length > 0 ? <AddResults playlist={playlist} query={deferred} /> : null}
    </section>
  );
}

function AddResults({ playlist, query }: { readonly playlist: Playlist; readonly query: string }) {
  const results = useRead(useMusic().library.search, { query, limit: 8 });
  const addToPlaylist = useAddToPlaylist();

  if (results === undefined) return <TrackListSkeleton rows={3} />;

  if (results.tracks.length === 0) {
    return <p className="font-sans text-base/sm text-text-muted">No songs match “{query}”.</p>;
  }

  return (
    <div className="flex max-w-160 flex-col">
      {results.tracks.map((track) => (
        <TrackMenu key={track.id} track={track}>
          <div className="flex h-13 items-center gap-3 rounded-sm px-2 hover:bg-surface data-popup-open:bg-surface">
            <Artwork url={track.artUrl} seed={track.albumId} className="size-row rounded-xs" />
            <span className="flex min-w-0 grow flex-col gap-px">
              <span className="truncate font-sans text-base/sm text-text">{track.title}</span>
              <span className="truncate font-sans text-sm/xs text-text-muted">
                <ArtistCredits item={track} links={false} /> · {track.album}
              </span>
            </span>
            <span className="font-mono text-sm/xs text-text-muted">
              {formatDuration(track.durationMs)}
            </span>
            <Button
              variant="secondary"
              size="sm"
              className="pl-3"
              onClick={() => addToPlaylist(playlist, [track.id])}
            >
              <PlusIcon />
              Add
            </Button>
          </div>
        </TrackMenu>
      ))}
    </div>
  );
}

function PlaylistError(props: ErrorComponentProps) {
  return <DetailError {...props} copy={MISSING} />;
}
