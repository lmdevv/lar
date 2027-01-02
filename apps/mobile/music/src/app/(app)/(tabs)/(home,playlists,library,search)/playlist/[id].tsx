import { PlaylistId } from "@lar-media/music-core/ids";
import type { Playlist, PlaylistEntry } from "@lar-media/music-core/models";
import { can, canEditPlaylistItems } from "@/lib/capabilities";
import { creditText } from "@lar-media/music-core/credits";
import { router, useLocalSearchParams } from "expo-router";
import { Ellipsis, ListMusic, Plus } from "lucide-react-native";

import { useHandedCard } from "@/components/browse/handoff";
import { DownloadButton } from "@/components/downloads/download-button";
import { OfflineCollectionPage } from "@/components/downloads/offline-collection";
import { OwnerHeader, SharedHeader, openAddSongs } from "@/components/playlists/playlist-header";
import { SongListPage } from "@/components/playlists/song-list-page";
import type { SongEntry } from "@/components/playlists/song-list-page";
import { ContentUnavailable } from "@/components/states/content-unavailable";
import { OfflineNotice } from "@/components/states/offline-notice";
import { usePlaylist } from "@/components/playlists/use-playlist";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { IconButton } from "@/components/ui/icon-button";
import { Page } from "@/components/ui/page";
import { useScreenOpenMark } from "@/lib/app-events";
import { pageContent } from "@/lib/handoff";
import { offlinePlaylist } from "@/lib/offline-library";
import { useContentLayout } from "@/lib/window-layout";
import { usePlayerActions } from "@/player";
import { useServerReach } from "@/session/server-reach";
import { useMaybeMe } from "@/session/me";

const REASONS = {
  missing: "File missing",
  no_access: "In a library you can’t open",
} as const;

/** Why an entry can't play, or its song's artists. */
const subtitleOf = (entry: PlaylistEntry): string => {
  if (!entry.available && entry.reason !== null) return REASONS[entry.reason];

  return entry.track === null ? "" : creditText(entry.track);
};

const songOf = (entry: PlaylistEntry): SongEntry => ({
  key: entry.itemId,
  song: entry.track,
  title: entry.track?.title ?? "Unavailable song",
  subtitle: subtitleOf(entry),
  artUrl: entry.track?.artUrl ?? null,
  playable: entry.available && entry.track !== null,
});

function ActionsButton({ id }: { readonly id: PlaylistId }) {
  return (
    <IconButton
      icon={Ellipsis}
      label="Playlist actions"
      onPress={() => router.push({ pathname: "/playlist/[id]/actions", params: { id } })}
    />
  );
}

function Empty({ playlist, canEdit }: { readonly playlist: Playlist; readonly canEdit: boolean }) {
  return (
    <EmptyState
      icon={ListMusic}
      title="Make it yours."
      body={
        canEdit
          ? "Add a few songs to start\nyour next favorite playlist."
          : "No songs here yet.\nCheck back soon."
      }
      primary={
        canEdit ? (
          <Button label="Add songs" icon={Plus} onPress={() => openAddSongs(playlist)} />
        ) : undefined
      }
    />
  );
}

/**
 * The playlist's page from `playlist` and its `items`, or while `items` is null, from a pressed
 * row's card: the header with every control waiting, and no songs or bar actions yet.
 */
function Loaded({
  playlist,
  items,
  canShare,
}: {
  readonly playlist: Playlist;
  readonly items: ReadonlyArray<PlaylistEntry> | null;
  readonly canShare: boolean;
}) {
  const { play } = usePlayerActions();
  const { tablet } = useContentLayout();
  const owner = playlist.access === "owner";
  const canEdit = canEditPlaylistItems(playlist.access);
  const pending = items === null;
  const songs = (items ?? []).map(songOf);

  const trackIds = songs.flatMap((song) =>
    song.playable && song.song !== null ? [song.song.id] : [],
  );

  const actions = <ActionsButton id={playlist.id} />;

  if (owner && items?.length === 0) {
    return (
      <Page title={playlist.name} trailing={actions}>
        <Empty playlist={playlist} canEdit />
      </Page>
    );
  }

  const trailing = pending ? undefined : (
    <>
      <DownloadButton target={{ kind: "playlist", id: playlist.id }} title={playlist.name} />
      {actions}
    </>
  );

  return (
    <SongListPage
      bar={owner || tablet ? { trailing } : { title: playlist.name, trailing }}
      songs={songs}
      onPlay={(index) => void play(trackIds, index)}
      header={
        owner ? (
          <>
            <OfflineNotice variant="bar" className="pb-4" />
            <OwnerHeader
              playlist={playlist}
              canShare={canShare}
              trackIds={trackIds}
              tablet={tablet}
              pending={pending}
            />
          </>
        ) : (
          <>
            <OfflineNotice variant="bar" className="pb-4" />
            <SharedHeader
              playlist={playlist}
              trackIds={trackIds}
              tablet={tablet}
              pending={pending}
            />
            {items?.length === 0 ? <Empty playlist={playlist} canEdit={canEdit} /> : null}
          </>
        )
      }
    />
  );
}

function PlaylistPage({ playlistId }: { readonly playlistId: PlaylistId }) {
  const handed = useHandedCard("playlist", playlistId);

  const content = pageContent(
    playlistId,
    handed,
    usePlaylist(playlistId),
    (detail) => detail.playlist.id,
  );

  const openMark = useScreenOpenMark("playlist", playlistId, content.kind === "ready");
  const me = useMaybeMe();
  const reach = useServerReach();
  const canShare = me !== null && can(me, "share");

  if (content.kind === "loading" && reach !== "online") {
    return (
      <OfflineCollectionPage
        kind="playlist"
        find={(library) => offlinePlaylist(library, playlistId)}
      />
    );
  }

  if (content.kind === "unavailable" || content.kind === "failed") {
    return <ContentUnavailable kind="playlist" state={content} />;
  }

  const { playlist, items } =
    content.kind === "ready" ? content.detail : { playlist: content.card, items: null };

  if (playlist === null) return <Page>{null}</Page>;

  return (
    <>
      <Loaded playlist={playlist} items={items} canShare={canShare} />
      {openMark}
    </>
  );
}

export default function PlaylistScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const playlistId = PlaylistId.make(id);

  return <PlaylistPage key={playlistId} playlistId={playlistId} />;
}
