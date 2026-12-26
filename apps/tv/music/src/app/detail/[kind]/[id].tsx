import { describeFailure } from "@lar-media/mobile-core/failure";
import { useAllPages } from "@lar-media/mobile-core/pages";
import type { Paged } from "@lar-media/mobile-core/pages";
import { creditText } from "@lar-media/music-core/credits";
import { artSource } from "@lar-media/music-core/media-url";
import { asAlbumId, asArtistId, asPlaylistId } from "@lar-media/music-core/models";
import type { AlbumId, ArtistId, PlaylistId } from "@lar-media/music-core/models";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { cubeCovers } from "@lar-media/tv-ui/cube";
import { TvLoading, TvMessage, TvScreen } from "@lar-media/tv-ui/layout";
import { router, useLocalSearchParams } from "expo-router";

import { ArtistDetail } from "@/components/artist-detail";
import { CollectionDetail } from "@/components/collection-detail";
import { collectionMeta, parseMusicDetailKind } from "@/lib/routes";
import { resolveArtUrls } from "@/lib/shelves";
import { useTvPlayer } from "@/player/tv-player";

const PAGE_SIZE = 100;

const HERO_ART_PX = 1024;

type CompletedPages<Row> =
  | { readonly kind: "loading" }
  | { readonly kind: "failed"; readonly message: string; readonly retry: () => void }
  | { readonly kind: "ready"; readonly rows: ReadonlyArray<Row> };

const completePagesOf = <Row,>(paged: Paged<Row>): CompletedPages<Row> => {
  if (paged.status === "loading") return { kind: "loading" };

  if (paged.status === "failed") {
    return { kind: "failed", message: paged.message, retry: paged.retry };
  }

  if (paged.next.kind === "failed") {
    return { kind: "failed", message: paged.next.message, retry: paged.next.retry };
  }

  if (paged.next.kind !== "done") return { kind: "loading" };

  return { kind: "ready", rows: paged.rows };
};

function AlbumDetailView({ albumId }: { readonly albumId: AlbumId }) {
  const platform = usePlatform();
  const { mediaUrl } = useTvPlayer();
  const album = usePlatformQuery(platform.music.albums.get, { albumId });

  const tracks = completePagesOf(
    useAllPages(
      platform.music.albums.tracks,
      (paginationOpts) => ({ albumId, paginationOpts }),
      PAGE_SIZE,
    ),
  );

  if (album.status === "loading" || tracks.kind === "loading") {
    return (
      <TvScreen>
        <TvLoading label="Loading album" />
      </TvScreen>
    );
  }

  if (album.status === "error") {
    return (
      <TvScreen>
        <TvMessage
          title="Album did not load"
          description={describeFailure(album.error)}
          actions={[{ label: "Try again", onPress: album.retry }]}
        />
      </TvScreen>
    );
  }

  if (tracks.kind === "failed") {
    return (
      <TvScreen>
        <TvMessage
          title="Tracks did not load"
          description={tracks.message}
          actions={[{ label: "Try again", onPress: tracks.retry }]}
        />
      </TvScreen>
    );
  }

  const albumArtist = creditText(album.data.album);

  return (
    <CollectionDetail
      title={album.data.album.title}
      artist={albumArtist}
      meta={collectionMeta({
        year: album.data.album.year,
        songCount: tracks.rows.length,
        durationMs: album.data.durationMs,
      })}
      artUrl={artSource(mediaUrl, album.data.album.artUrl, HERO_ART_PX)?.uri ?? null}
      tracks={tracks.rows}
      albumArtist={albumArtist}
    />
  );
}

function ArtistDetailView({ artistId }: { readonly artistId: ArtistId }) {
  const platform = usePlatform();
  const artist = usePlatformQuery(platform.music.artists.get, { artistId });

  const albums = completePagesOf(
    useAllPages(
      platform.music.artists.albums,
      (paginationOpts) => ({ artistId, paginationOpts }),
      PAGE_SIZE,
    ),
  );

  if (artist.status === "loading") {
    return (
      <TvScreen>
        <TvLoading label="Loading artist" />
      </TvScreen>
    );
  }

  if (artist.status === "error") {
    return (
      <TvScreen>
        <TvMessage
          title="Artist did not load"
          description={describeFailure(artist.error)}
          actions={[{ label: "Try again", onPress: artist.retry }]}
        />
      </TvScreen>
    );
  }

  return (
    <ArtistDetail
      artist={artist.data.artist}
      albums={albums.kind === "ready" ? albums.rows : []}
      topTracks={artist.data.topTracks}
      onRetryAlbums={albums.kind === "failed" ? albums.retry : undefined}
    />
  );
}

function PlaylistDetailView({ playlistId }: { readonly playlistId: PlaylistId }) {
  const platform = usePlatform();
  const { mediaUrl } = useTvPlayer();
  const playlist = usePlatformQuery(platform.music.playlists.get, { playlistId });

  const items = completePagesOf(
    useAllPages(
      platform.music.playlists.items,
      (paginationOpts) => ({ playlistId, paginationOpts }),
      PAGE_SIZE,
    ),
  );

  if (playlist.status === "loading" || items.kind === "loading") {
    return (
      <TvScreen>
        <TvLoading label="Loading playlist" />
      </TvScreen>
    );
  }

  if (playlist.status === "error") {
    return (
      <TvScreen>
        <TvMessage
          title="Playlist did not load"
          description={describeFailure(playlist.error)}
          actions={[{ label: "Try again", onPress: playlist.retry }]}
        />
      </TvScreen>
    );
  }

  if (items.kind === "failed") {
    return (
      <TvScreen>
        <TvMessage
          title="Playlist tracks did not load"
          description={items.message}
          actions={[{ label: "Try again", onPress: items.retry }]}
        />
      </TvScreen>
    );
  }

  const tracks = items.rows.flatMap((entry) => (entry.track === null ? [] : [entry.track]));

  return (
    <CollectionDetail
      title={playlist.data.name}
      artist={playlist.data.owner?.name}
      meta={collectionMeta({
        songCount: tracks.length,
        durationMs: playlist.data.durationMs,
      })}
      artUrl={artSource(mediaUrl, playlist.data.artUrls[0] ?? null, HERO_ART_PX)?.uri ?? null}
      covers={cubeCovers(resolveArtUrls(mediaUrl, playlist.data.artUrls, HERO_ART_PX))}
      tracks={tracks}
      showTrackArt
    />
  );
}

/** Album, artist, and playlist detail route for Lar Music TV. */
export default function MusicDetailRoute() {
  const params = useLocalSearchParams<{ readonly kind?: string; readonly id?: string }>();
  const kind = parseMusicDetailKind(params.kind);
  const id = params.id !== undefined && params.id !== "" ? params.id : null;

  if (kind === null || id === null) {
    return (
      <TvScreen>
        <TvMessage
          title="Not found"
          actions={[{ label: "Go back", onPress: () => router.back() }]}
        />
      </TvScreen>
    );
  }

  if (kind === "album") return <AlbumDetailView albumId={asAlbumId(id)} />;

  if (kind === "artist") return <ArtistDetailView artistId={asArtistId(id)} />;

  return <PlaylistDetailView playlistId={asPlaylistId(id)} />;
}
