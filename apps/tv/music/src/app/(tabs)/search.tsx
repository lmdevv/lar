import { describeFailure } from "@lar-media/mobile-core/failure";
import { useAllPages } from "@lar-media/mobile-core/pages";
import { creditText } from "@lar-media/music-core/credits";
import { countOf } from "@lar-media/music-core/format";
import { artSource } from "@lar-media/music-core/media-url";
import { foldSearchText } from "@lar-media/music-core/search-text";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { FocusRow } from "@lar-media/tv-ui/controls";
import { cubeCovers } from "@lar-media/tv-ui/cube";
import { TvTextField } from "@lar-media/tv-ui/field";
import { TV_MARGIN_X, TvLoading, TvMessage } from "@lar-media/tv-ui/layout";
import { ART_BLEED, FocusArt, FocusShelf } from "@lar-media/tv-ui/shelf";
import { useTvTheme } from "@lar-media/tv-ui/theme";
import { TYPE } from "@lar-media/tv-ui/type";
import { router } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { FlatList, ScrollView, StyleSheet, Text, TVFocusGuideView, View } from "react-native";

import { albumRoute, artistRoute, formatClock, playlistRoute } from "@/lib/routes";
import { fitWholeRows, fitWholeShelves, resolveArtUrls } from "@/lib/shelves";
import { useTvPlayer } from "@/player/tv-player";

const DEBOUNCE_MS = 250;

const SEARCH_LIMIT = 20;

const BROWSE_ARTISTS_LIMIT = 20;

const CARD_ART_PX = 512;

const THUMB_ART_PX = 256;

const SEARCH_TOP = 152;

const SEARCH_COVER_SIZE = 212;

const COVERS_COLUMN_WIDTH = 800;

const COLUMNS_GAP = 80;

const ROW_BLEED = 40;

const FIELD_HEIGHT = 87;

const FIELD_GAP = 24;

const CONTENT_HEIGHT = 1080 - SEARCH_TOP - FIELD_HEIGHT - FIELD_GAP;

const SONGS_HEADING_SPACE = 42 + ART_BLEED;

const ART_ROW_HEIGHT = 100;

const SONGS_LIST_HEIGHT = fitWholeRows(CONTENT_HEIGHT - SONGS_HEADING_SPACE, ART_ROW_HEIGHT).height;

/** FocusShelf total height for a 212pt cover shelf: heading + vertical bleeds + art + 1-line caption. */
const SINGLE_CAPTION_SHELF_HEIGHT = 42 + 2 * ART_BLEED + SEARCH_COVER_SIZE + 64;

/** FocusShelf total height for a 212pt cover shelf with title and subtitle captions. */
const DOUBLE_CAPTION_SHELF_HEIGHT = 42 + 2 * ART_BLEED + SEARCH_COVER_SIZE + 96;

/** Finds songs, albums, artists, and playlists. Browses artists and playlists before typing. */
export default function MusicSearchRoute() {
  const theme = useTvTheme();
  const platform = usePlatform();
  const { mediaUrl, nowPlaying, play } = useTvPlayer();
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");

  useEffect(() => {
    const timer = setTimeout(() => setQuery(text.trim()), DEBOUNCE_MS);

    return () => clearTimeout(timer);
  }, [text]);

  const browseArtists = usePlatformQuery(platform.music.artists.list, {
    paginationOpts: { numItems: BROWSE_ARTISTS_LIMIT, cursor: null },
  });

  const playlists = useAllPages(
    platform.music.playlists.list,
    (paginationOpts) => ({ paginationOpts }),
    40,
  );

  const results = usePlatformQuery(
    platform.music.library.search,
    ...(query === "" ? (["skip"] as const) : ([{ query, limit: SEARCH_LIMIT }] as const)),
  );

  const playlistsFailed =
    playlists.status === "failed"
      ? playlists
      : playlists.status === "ready" && playlists.next.kind === "failed"
        ? playlists.next
        : undefined;

  const playlistsLoading =
    playlistsFailed === undefined &&
    (playlists.status !== "ready" || playlists.next.kind !== "done");

  const matchedPlaylists = useMemo(() => {
    if (query === "" || playlists.status !== "ready") return [];

    const needle = foldSearchText(query);

    return playlists.rows.filter((playlist) => foldSearchText(playlist.name).includes(needle));
  }, [query, playlists]);

  const renderBrowse = () => {
    const artistRows = browseArtists.status === "success" ? browseArtists.data.page : [];
    const playlistRows = playlists.status === "ready" ? playlists.rows : [];

    const artistsFailed = browseArtists.status === "error" ? browseArtists : undefined;
    const showsArtists = artistRows.length > 0 || artistsFailed !== undefined;
    const showsPlaylists = playlistRows.length > 0 || playlistsFailed !== undefined;

    if (!showsArtists && !showsPlaylists) return null;

    const browseShelfHeights = [
      ...(showsArtists ? [SINGLE_CAPTION_SHELF_HEIGHT] : []),
      ...(showsPlaylists ? [DOUBLE_CAPTION_SHELF_HEIGHT] : []),
    ];

    const browseHeight = fitWholeShelves(CONTENT_HEIGHT, browseShelfHeights);

    return (
      <ScrollView
        showsVerticalScrollIndicator={false}
        style={[styles.clippedScroll, { height: browseHeight }]}
      >
        <FocusShelf
          title="Artists"
          items={artistRows}
          onRetryMore={artistsFailed?.retry}
          keyExtractor={(artist) => artist.id}
          renderItem={(artist) => (
            <FocusArt
              title={artist.name}
              imageUrl={artSource(mediaUrl, artist.artUrl, CARD_ART_PX)?.uri}
              width={SEARCH_COVER_SIZE}
              height={SEARCH_COVER_SIZE}
              caption="below"
              round
              onPress={() => router.push(artistRoute(artist.id))}
            />
          )}
        />

        <FocusShelf
          title="Playlists"
          items={playlistRows}
          onRetryMore={playlistsFailed?.retry}
          keyExtractor={(playlist) => playlist.id}
          renderItem={(playlist) => (
            <FocusArt
              title={playlist.name}
              subtitle={countOf(playlist.trackCount, "song")}
              imageUrl={artSource(mediaUrl, playlist.artUrls[0] ?? null, CARD_ART_PX)?.uri}
              covers={cubeCovers(resolveArtUrls(mediaUrl, playlist.artUrls, CARD_ART_PX))}
              width={SEARCH_COVER_SIZE}
              height={SEARCH_COVER_SIZE}
              caption="below"
              onPress={() => router.push(playlistRoute(playlist.id))}
            />
          )}
        />
      </ScrollView>
    );
  };

  const renderBody = () => {
    if (query === "") return renderBrowse();

    if (results.status === "loading") return <TvLoading label="Searching" />;

    if (results.status === "error") {
      return (
        <TvMessage
          title="Search failed"
          description={describeFailure(results.error)}
          actions={[{ label: "Try again", onPress: results.retry }]}
        />
      );
    }

    const { albums, artists, tracks } = results.data;
    const showsPlaylists = matchedPlaylists.length > 0 || playlistsFailed !== undefined;
    const hasCovers = albums.length > 0 || artists.length > 0 || showsPlaylists;
    const hasSongs = tracks.length > 0;

    if (!hasCovers && !hasSongs) {
      if (playlistsLoading) return <TvLoading label="Searching" />;

      return <TvMessage title={`No match for “${query}”`} />;
    }

    const coverShelfHeights = [
      ...(albums.length > 0 ? [DOUBLE_CAPTION_SHELF_HEIGHT] : []),
      ...(artists.length > 0 ? [SINGLE_CAPTION_SHELF_HEIGHT] : []),
      ...(showsPlaylists ? [DOUBLE_CAPTION_SHELF_HEIGHT] : []),
    ];

    const coversHeight = fitWholeShelves(CONTENT_HEIGHT, coverShelfHeights);
    const trackIds = tracks.map((track) => track.id);

    const coverShelves = (
      <>
        <FocusShelf
          title="Albums"
          items={albums}
          keyExtractor={(album) => album.id}
          renderItem={(album) => (
            <FocusArt
              title={album.title}
              subtitle={creditText(album)}
              imageUrl={artSource(mediaUrl, album.artUrl, CARD_ART_PX)?.uri}
              width={SEARCH_COVER_SIZE}
              height={SEARCH_COVER_SIZE}
              caption="below"
              onPress={() => router.push(albumRoute(album.id))}
            />
          )}
        />

        <FocusShelf
          title="Artists"
          items={artists}
          keyExtractor={(artist) => artist.id}
          renderItem={(artist) => (
            <FocusArt
              title={artist.name}
              imageUrl={artSource(mediaUrl, artist.artUrl, CARD_ART_PX)?.uri}
              width={SEARCH_COVER_SIZE}
              height={SEARCH_COVER_SIZE}
              caption="below"
              round
              onPress={() => router.push(artistRoute(artist.id))}
            />
          )}
        />

        <FocusShelf
          title="Playlists"
          items={matchedPlaylists}
          onRetryMore={playlistsFailed?.retry}
          keyExtractor={(playlist) => playlist.id}
          renderItem={(playlist) => (
            <FocusArt
              title={playlist.name}
              subtitle={countOf(playlist.trackCount, "song")}
              imageUrl={artSource(mediaUrl, playlist.artUrls[0] ?? null, CARD_ART_PX)?.uri}
              covers={cubeCovers(resolveArtUrls(mediaUrl, playlist.artUrls, CARD_ART_PX))}
              width={SEARCH_COVER_SIZE}
              height={SEARCH_COVER_SIZE}
              caption="below"
              onPress={() => router.push(playlistRoute(playlist.id))}
            />
          )}
        />
      </>
    );

    const songList = (
      <TVFocusGuideView autoFocus>
        <Text style={[TYPE.heading, styles.songsTitle, { color: theme.text }]}>Songs</Text>
        <FlatList
          data={tracks}
          keyExtractor={(track) => track.id}
          showsVerticalScrollIndicator={false}
          style={styles.songsList}
          contentContainerStyle={styles.songsListContent}
          renderItem={({ item, index }) => (
            <FocusRow
              leadingImageUrl={artSource(mediaUrl, item.artUrl, THUMB_ART_PX)?.uri ?? null}
              title={item.title}
              subtitle={creditText(item)}
              detail={formatClock(item.durationMs)}
              playing={nowPlaying?.trackId === item.id}
              onPress={() => {
                void play(trackIds, index);
                router.push("/now-playing");
              }}
            />
          )}
        />
      </TVFocusGuideView>
    );

    if (!hasSongs) {
      return (
        <ScrollView
          showsVerticalScrollIndicator={false}
          style={[styles.clippedScroll, { height: coversHeight }]}
        >
          {coverShelves}
        </ScrollView>
      );
    }

    if (!hasCovers) {
      return <View style={styles.fullSongs}>{songList}</View>;
    }

    return (
      <View style={styles.splitResults}>
        <View style={styles.coversColumn}>
          <ScrollView
            showsVerticalScrollIndicator={false}
            style={[styles.clippedScroll, { height: coversHeight }]}
          >
            {coverShelves}
          </ScrollView>
        </View>

        <View style={styles.songsColumn}>{songList}</View>
      </View>
    );
  };

  return (
    <View style={styles.screen}>
      <View style={styles.field}>
        <TvTextField
          icon="search"
          placeholder="Songs, albums, artists"
          preferredFocus
          value={text}
          onChange={setText}
        />
      </View>

      {renderBody()}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    paddingTop: SEARCH_TOP,
  },
  field: {
    marginHorizontal: TV_MARGIN_X,
    marginBottom: FIELD_GAP,
  },
  clippedScroll: {
    flexGrow: 0,
  },
  fullSongs: {
    paddingHorizontal: TV_MARGIN_X,
  },
  splitResults: {
    flex: 1,
    flexDirection: "row",
  },
  coversColumn: {
    width: COVERS_COLUMN_WIDTH,
    flexShrink: 0,
    flexGrow: 0,
  },
  songsColumn: {
    flex: 1,
    marginLeft: COLUMNS_GAP,
    paddingRight: TV_MARGIN_X,
  },
  songsTitle: {
    marginTop: 10,
    marginBottom: ART_BLEED - 10,
  },
  songsList: {
    height: SONGS_LIST_HEIGHT,
    flexGrow: 0,
    marginHorizontal: -ROW_BLEED,
  },
  songsListContent: {
    paddingHorizontal: ROW_BLEED,
  },
});
