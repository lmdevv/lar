import { usePages } from "@lar-media/mobile-core/pages";
import type { Paged } from "@lar-media/mobile-core/pages";
import { creditText } from "@lar-media/music-core/credits";
import { countOf } from "@lar-media/music-core/format";
import { artSource } from "@lar-media/music-core/media-url";
import { usePlatform } from "@lar-media/sdk/react";
import { FocusButton, FocusRow } from "@lar-media/tv-ui/controls";
import { cubeCovers } from "@lar-media/tv-ui/cube";
import { TV_MARGIN_X, TvLoading, TvMessage } from "@lar-media/tv-ui/layout";
import { router } from "expo-router";
import { useState } from "react";
import { FlatList, StyleSheet, TVFocusGuideView, View } from "react-native";

import { CoverGrid } from "@/components/cover-grid";
import type { CoverGridItem } from "@/components/cover-grid";
import { LIST_END_ROOM, ListEndFade } from "@/components/list-scrim";
import { albumRoute, artistRoute, formatClock, playlistRoute } from "@/lib/routes";
import { resolveArtUrls, songArtistAlbum } from "@/lib/shelves";
import { useTvPlayer } from "@/player/tv-player";

const CARD_ART_PX = 512;

const THUMB_ART_PX = 256;

const PAGE_LIMIT = 40;

const SONG_LIST_WIDTH = 1400;

const SECTIONS_TOP_OFFSET = 152;

const SMALL_BUTTON_BLEED = 22;

const SECTIONS_BOTTOM_GAP = 8;

const SONG_LIST_TOP_GAP = 12;

const SECTIONS = [
  { id: "albums", label: "Albums" },
  { id: "artists", label: "Artists" },
  { id: "playlists", label: "Playlists" },
  { id: "songs", label: "Songs" },
] as const;

type SectionId = (typeof SECTIONS)[number]["id"];

function PagedRetryFooter({
  next,
}: {
  readonly next: Extract<Paged<unknown>, { readonly status: "ready" }>["next"];
}) {
  if (next.kind !== "failed") return null;

  return (
    <View style={styles.footerRetry}>
      <FocusButton label="Try loading more" onPress={next.retry} />
    </View>
  );
}

/** Stands in for a section with nothing to show yet, whether or not more pages may follow. */
function NoRows({
  name,
  next,
}: {
  readonly name: SectionId;
  readonly next: Extract<Paged<unknown>, { readonly status: "ready" }>["next"];
}) {
  if (next.kind === "done") return <TvMessage title={`No ${name} yet`} />;

  if (next.kind !== "failed") return <TvLoading label={`Loading ${name}`} />;

  return (
    <TvMessage
      title={`The ${name} did not load`}
      description={next.message}
      actions={[{ label: "Try again", onPress: next.retry }]}
    />
  );
}

/** Library tab with compact section choices, six-column cover grids, and capped-width song rows. */
export default function MusicLibraryRoute() {
  const platform = usePlatform();
  const { mediaUrl, nowPlaying, play } = useTvPlayer();
  const [section, setSection] = useState<SectionId>("albums");

  const albums = usePages(
    platform.music.albums.list,
    section === "albums" ? (paginationOpts) => ({ paginationOpts }) : "skip",
    PAGE_LIMIT,
  );

  const artists = usePages(
    platform.music.artists.list,
    section === "artists" ? (paginationOpts) => ({ paginationOpts }) : "skip",
    PAGE_LIMIT,
  );

  const playlists = usePages(
    platform.music.playlists.list,
    section === "playlists" ? (paginationOpts) => ({ paginationOpts }) : "skip",
    PAGE_LIMIT,
  );

  const songs = usePages(
    platform.music.tracks.list,
    section === "songs" ? (paginationOpts) => ({ paginationOpts }) : "skip",
    PAGE_LIMIT,
  );

  const renderSectionBody = () => {
    if (section === "songs") {
      if (songs.status === "loading") return <TvLoading label="Loading songs" />;

      if (songs.status === "failed") {
        return (
          <TvMessage
            title="Songs did not load"
            description={songs.message}
            actions={[{ label: "Try again", onPress: songs.retry }]}
          />
        );
      }

      if (songs.rows.length === 0) return <NoRows name="songs" next={songs.next} />;

      const trackIds = songs.rows.map((track) => track.id);

      return (
        <FlatList
          data={songs.rows}
          keyExtractor={(track) => track.id}
          showsVerticalScrollIndicator={false}
          style={styles.songListView}
          contentContainerStyle={styles.songList}
          ListFooterComponent={<PagedRetryFooter next={songs.next} />}
          onEndReached={songs.next.kind === "more" ? songs.next.load : undefined}
          onEndReachedThreshold={0.4}
          renderItem={({ item, index }) => (
            <View style={styles.songRow}>
              <FocusRow
                leadingImageUrl={artSource(mediaUrl, item.artUrl, THUMB_ART_PX)?.uri ?? null}
                title={item.title}
                subtitle={songArtistAlbum(creditText(item), item.album)}
                detail={formatClock(item.durationMs)}
                playing={nowPlaying?.trackId === item.id}
                onPress={() => {
                  void play(trackIds, index);
                  router.push("/now-playing");
                }}
              />
            </View>
          )}
        />
      );
    }

    if (section === "albums") {
      if (albums.status === "loading") return <TvLoading label="Loading albums" />;

      if (albums.status === "failed") {
        return (
          <TvMessage
            title="Albums did not load"
            description={albums.message}
            actions={[{ label: "Try again", onPress: albums.retry }]}
          />
        );
      }

      if (albums.rows.length === 0) return <NoRows name="albums" next={albums.next} />;

      const items: ReadonlyArray<CoverGridItem> = albums.rows.map((album) => ({
        id: album.id,
        title: album.title,
        subtitle: creditText(album),
        imageUrl: artSource(mediaUrl, album.artUrl, CARD_ART_PX)?.uri,
        onPress: () => router.push(albumRoute(album.id)),
      }));

      return (
        <CoverGrid
          items={items}
          footer={<PagedRetryFooter next={albums.next} />}
          onEndReached={albums.next.kind === "more" ? albums.next.load : undefined}
        />
      );
    }

    if (section === "artists") {
      if (artists.status === "loading") return <TvLoading label="Loading artists" />;

      if (artists.status === "failed") {
        return (
          <TvMessage
            title="Artists did not load"
            description={artists.message}
            actions={[{ label: "Try again", onPress: artists.retry }]}
          />
        );
      }

      if (artists.rows.length === 0) return <NoRows name="artists" next={artists.next} />;

      const items: ReadonlyArray<CoverGridItem> = artists.rows.map((artist) => ({
        id: artist.id,
        title: artist.name,
        imageUrl: artSource(mediaUrl, artist.artUrl, CARD_ART_PX)?.uri,
        round: true,
        onPress: () => router.push(artistRoute(artist.id)),
      }));

      return (
        <CoverGrid
          items={items}
          footer={<PagedRetryFooter next={artists.next} />}
          onEndReached={artists.next.kind === "more" ? artists.next.load : undefined}
        />
      );
    }

    if (playlists.status === "loading") return <TvLoading label="Loading playlists" />;

    if (playlists.status === "failed") {
      return (
        <TvMessage
          title="Playlists did not load"
          description={playlists.message}
          actions={[{ label: "Try again", onPress: playlists.retry }]}
        />
      );
    }

    if (playlists.rows.length === 0) return <NoRows name="playlists" next={playlists.next} />;

    const items: ReadonlyArray<CoverGridItem> = playlists.rows.map((playlist) => ({
      id: playlist.id,
      title: playlist.name,
      subtitle: countOf(playlist.trackCount, "song"),
      imageUrl: artSource(mediaUrl, playlist.artUrls[0] ?? null, CARD_ART_PX)?.uri,
      covers: cubeCovers(resolveArtUrls(mediaUrl, playlist.artUrls, CARD_ART_PX)),
      onPress: () => router.push(playlistRoute(playlist.id)),
    }));

    return (
      <CoverGrid
        items={items}
        footer={<PagedRetryFooter next={playlists.next} />}
        onEndReached={playlists.next.kind === "more" ? playlists.next.load : undefined}
      />
    );
  };

  return (
    <View style={styles.screen}>
      <TVFocusGuideView autoFocus style={styles.sections}>
        {SECTIONS.map((item) => (
          <FocusButton
            key={item.id}
            label={item.label}
            size="small"
            muted={section !== item.id}
            selected={section === item.id}
            preferredFocus={item.id === "albums"}
            onPress={() => setSection(item.id)}
          />
        ))}
      </TVFocusGuideView>

      <View style={styles.body}>{renderSectionBody()}</View>
      <ListEndFade />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    paddingTop: SECTIONS_TOP_OFFSET,
  },
  sections: {
    paddingHorizontal: TV_MARGIN_X - SMALL_BUTTON_BLEED,
    paddingBottom: SECTIONS_BOTTOM_GAP,
    flexDirection: "row",
    gap: 8,
  },
  body: {
    flex: 1,
  },
  songListView: {
    marginTop: SONG_LIST_TOP_GAP,
    flex: 1,
  },
  songList: {
    paddingHorizontal: TV_MARGIN_X,
    paddingBottom: LIST_END_ROOM,
  },
  songRow: {
    width: "100%",
    maxWidth: SONG_LIST_WIDTH,
  },
  footerRetry: {
    marginTop: 24,
    alignItems: "flex-start",
  },
});
