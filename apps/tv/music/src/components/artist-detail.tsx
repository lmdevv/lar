import { countOf } from "@lar-media/music-core/format";
import { artSource } from "@lar-media/music-core/media-url";
import type { AlbumCard, ArtistCard, Track } from "@lar-media/music-core/models";
import { TvAmbientBackdrop } from "@lar-media/tv-ui/backdrop";
import { FocusButton, FocusRow } from "@lar-media/tv-ui/controls";
import { TV_MARGIN_X, TvScreen } from "@lar-media/tv-ui/layout";
import { FocusArt, FocusShelf } from "@lar-media/tv-ui/shelf";
import { useTvTheme } from "@lar-media/tv-ui/theme";
import { TYPE } from "@lar-media/tv-ui/type";
import { Image } from "expo-image";
import { router } from "expo-router";
import { ScrollView, StyleSheet, Text, TVFocusGuideView, View } from "react-native";

import { ListBackdropScrim } from "@/components/list-scrim";
import { pickStartIndex } from "@/lib/player-helpers";
import { albumRoute, formatClock } from "@/lib/routes";
import { useTvPlayer } from "@/player/tv-player";

const HERO_ART_PX = 1024;

const CARD_ART_PX = 512;

const THUMB_ART_PX = 256;

const TOP_OFFSET = 100;

const LEFT_WIDTH = 540;

const COLUMN_GAP = 80;

const ROW_BLEED = 40;

const PORTRAIT_SIZE = 360;

const ALBUM_COVER_SIZE = 220;

const MAX_TOP_SONGS_WITH_ALBUMS = 4;

const BOTTOM_PADDING = 80;

/** Props for `ArtistDetail`. */
export interface ArtistDetailProps {
  readonly artist: ArtistCard;
  readonly albums: ReadonlyArray<AlbumCard>;
  readonly topTracks: ReadonlyArray<Track>;
  readonly onRetryAlbums?: (() => void) | undefined;
}

/** Artist screen matching Album's split layout: portrait and actions left, top songs and albums right. */
export function ArtistDetail({ artist, albums, topTracks, onRetryAlbums }: ArtistDetailProps) {
  const theme = useTvTheme();
  const { mediaUrl, nowPlaying, play } = useTvPlayer();

  const portraitUrl = artSource(mediaUrl, artist.artUrl, HERO_ART_PX)?.uri;

  const ambientUrl =
    portraitUrl ?? artSource(mediaUrl, albums[0]?.artUrl ?? null, HERO_ART_PX)?.uri;

  const trackIds = topTracks.map((track) => track.id);

  const visibleTopTracks =
    albums.length > 0 ? topTracks.slice(0, MAX_TOP_SONGS_WITH_ALBUMS) : topTracks;

  /** Without `shuffle`, as from a song, the listener's Shuffle stays as it is. */
  const playFrom = (index: number | undefined, shuffle?: boolean) => {
    if (trackIds.length === 0) return;

    const start = pickStartIndex(trackIds.length, index, shuffle ?? false);

    void play(trackIds, start, shuffle);
    router.push("/now-playing");
  };

  return (
    <TvScreen>
      <TvAmbientBackdrop imageUrl={ambientUrl} dim={0.6} />
      <ListBackdropScrim />

      <View style={styles.split}>
        <TVFocusGuideView autoFocus style={styles.leftColumn}>
          {portraitUrl === undefined ? null : (
            <View style={styles.portraitShadow}>
              <View style={[styles.portraitWrap, { backgroundColor: theme.surface }]}>
                <Image source={{ uri: portraitUrl }} style={styles.portrait} contentFit="cover" />
              </View>
            </View>
          )}

          <Text
            style={[
              TYPE.title,
              portraitUrl === undefined ? undefined : styles.nameWithPortrait,
              { color: theme.text },
            ]}
            numberOfLines={2}
            adjustsFontSizeToFit
            minimumFontScale={0.75}
          >
            {artist.name}
          </Text>

          {albums.length === 0 ? null : (
            <Text style={[TYPE.meta, styles.meta, { color: theme.textMuted }]} numberOfLines={1}>
              {countOf(albums.length, "album")}
            </Text>
          )}

          <View style={styles.actions}>
            <FocusButton
              label="Play"
              icon="play"
              rank="primary"
              preferredFocus
              disabled={trackIds.length === 0}
              onPress={() => playFrom(0, false)}
            />
            <FocusButton
              label="Shuffle"
              icon="shuffle"
              rank="quiet"
              disabled={trackIds.length === 0}
              onPress={() => playFrom(undefined, true)}
            />
          </View>
        </TVFocusGuideView>

        <ScrollView
          style={styles.rightScroll}
          showsVerticalScrollIndicator={false}
          contentContainerStyle={styles.rightContent}
        >
          {visibleTopTracks.length > 0 ? (
            <View style={styles.topSongs}>
              <Text style={[TYPE.heading, styles.sectionTitle, { color: theme.text }]}>
                Top songs
              </Text>
              <TVFocusGuideView autoFocus>
                {visibleTopTracks.map((track, index) => (
                  <FocusRow
                    key={`${track.id}:${String(index)}`}
                    leadingImageUrl={artSource(mediaUrl, track.artUrl, THUMB_ART_PX)?.uri ?? null}
                    title={track.title}
                    subtitle={track.album}
                    detail={formatClock(track.durationMs)}
                    playing={nowPlaying?.trackId === track.id}
                    onPress={() => playFrom(index)}
                  />
                ))}
              </TVFocusGuideView>
            </View>
          ) : null}

          {onRetryAlbums !== undefined ? (
            <View style={styles.retryRow}>
              <FocusButton label="Try loading albums again" onPress={onRetryAlbums} />
            </View>
          ) : (
            <View style={topTracks.length > 0 ? styles.albumsBelow : styles.albumsFirst}>
              <FocusShelf
                title="Albums"
                items={albums}
                keyExtractor={(album) => album.id}
                renderItem={(album) => (
                  <FocusArt
                    title={album.title}
                    subtitle={album.year === null ? undefined : String(album.year)}
                    imageUrl={artSource(mediaUrl, album.artUrl, CARD_ART_PX)?.uri}
                    width={ALBUM_COVER_SIZE}
                    height={ALBUM_COVER_SIZE}
                    caption="below"
                    onPress={() => router.push(albumRoute(album.id))}
                  />
                )}
              />
            </View>
          )}
        </ScrollView>
      </View>
    </TvScreen>
  );
}

const styles = StyleSheet.create({
  split: {
    flex: 1,
    flexDirection: "row",
  },
  leftColumn: {
    width: LEFT_WIDTH,
    marginLeft: TV_MARGIN_X,
    paddingTop: TOP_OFFSET,
  },
  portraitShadow: {
    width: PORTRAIT_SIZE,
    height: PORTRAIT_SIZE,
    borderRadius: PORTRAIT_SIZE / 2,
    shadowColor: "#000000",
    shadowOpacity: 0.6,
    shadowRadius: 36,
    shadowOffset: { width: 0, height: 20 },
  },
  portraitWrap: {
    width: PORTRAIT_SIZE,
    height: PORTRAIT_SIZE,
    borderRadius: PORTRAIT_SIZE / 2,
    overflow: "hidden",
  },
  portrait: {
    width: "100%",
    height: "100%",
  },
  nameWithPortrait: {
    marginTop: 28,
  },
  meta: {
    marginTop: 10,
  },
  actions: {
    marginTop: 28,
    flexDirection: "row",
    gap: 16,
  },
  rightScroll: {
    flex: 1,
    marginLeft: COLUMN_GAP - ROW_BLEED,
  },
  rightContent: {
    paddingTop: TOP_OFFSET,
    paddingBottom: BOTTOM_PADDING,
  },
  topSongs: {
    paddingLeft: ROW_BLEED,
    paddingRight: TV_MARGIN_X,
  },
  sectionTitle: {
    marginBottom: 6,
  },
  retryRow: {
    marginTop: 24,
    paddingLeft: ROW_BLEED,
    alignItems: "flex-start",
  },
  albumsFirst: {
    marginLeft: ROW_BLEED - TV_MARGIN_X,
  },
  albumsBelow: {
    marginTop: 24,
    marginLeft: ROW_BLEED - TV_MARGIN_X,
  },
});
