import { creditText } from "@lar-media/music-core/credits";
import { artSource } from "@lar-media/music-core/media-url";
import type { Track } from "@lar-media/music-core/models";
import { TvAmbientBackdrop } from "@lar-media/tv-ui/backdrop";
import { FocusButton, FocusRow } from "@lar-media/tv-ui/controls";
import { ArtCube } from "@lar-media/tv-ui/cube";
import type { CubeCovers } from "@lar-media/tv-ui/cube";
import { TvIcon } from "@lar-media/tv-ui/icons";
import { TV_MARGIN_X, TvScreen } from "@lar-media/tv-ui/layout";
import { useTvTheme } from "@lar-media/tv-ui/theme";
import { TYPE } from "@lar-media/tv-ui/type";
import { Image } from "expo-image";
import { router } from "expo-router";
import { FlatList, StyleSheet, Text, TVFocusGuideView, View } from "react-native";

import { LIST_END_ROOM, ListBackdropScrim, ListEndFade } from "@/components/list-scrim";
import { pickStartIndex } from "@/lib/player-helpers";
import { formatClock } from "@/lib/routes";
import { trackArtistSubtitle } from "@/lib/shelves";
import { useTvPlayer } from "@/player/tv-player";

const COVER_SIZE = 520;

const COVER_RADIUS = 12;

const THUMB_ART_PX = 256;

const TOP_OFFSET = 100;

const COLUMN_GAP = 100;

const ROW_BLEED = 40;

/** Props for `CollectionDetail`. */
export interface CollectionDetailProps {
  readonly title: string;
  readonly artist?: string | undefined;
  readonly meta: string;
  readonly artUrl: string | null;
  /** Three distinct covers to draw the collection as an isometric cube, or null for a square cover. */
  readonly covers?: CubeCovers | null | undefined;
  readonly tracks: ReadonlyArray<Track>;
  /** When set, hides track artists that match the album's own artist. */
  readonly albumArtist?: string | undefined;
  /** Shows each song's cover art instead of a track number, for playlists. */
  readonly showTrackArt?: boolean | undefined;
}

/** Fixed cover or cube and actions at left, a track list to the bottom of the screen at right. */
export function CollectionDetail({
  title,
  artist,
  meta,
  artUrl,
  covers = null,
  tracks,
  albumArtist,
  showTrackArt = false,
}: CollectionDetailProps) {
  const theme = useTvTheme();
  const { mediaUrl, nowPlaying, play } = useTvPlayer();
  const trackIds = tracks.map((track) => track.id);

  /** Without `shuffle`, as from a song, the listener's Shuffle stays as it is. */
  const playFrom = (index: number | undefined, shuffle?: boolean) => {
    if (trackIds.length === 0) return;

    const start = pickStartIndex(trackIds.length, index, shuffle ?? false);

    void play(trackIds, start, shuffle);
    router.push("/now-playing");
  };

  return (
    <TvScreen>
      <TvAmbientBackdrop imageUrl={artUrl ?? undefined} dim={0.6} />
      <ListBackdropScrim />

      <View style={styles.split}>
        <TVFocusGuideView autoFocus style={styles.leftColumn}>
          {covers === null ? (
            <View style={styles.coverShadow}>
              <View style={[styles.coverWrap, { backgroundColor: theme.surface }]}>
                {artUrl === null ? (
                  <TvIcon name="music" color={theme.textSubtle} size={96} />
                ) : (
                  <Image source={{ uri: artUrl }} style={styles.cover} contentFit="cover" />
                )}
              </View>
            </View>
          ) : (
            <View style={styles.cubeWrap}>
              <ArtCube covers={covers} size={COVER_SIZE} />
            </View>
          )}

          <Text
            style={[TYPE.title, styles.title, { color: theme.text }]}
            numberOfLines={2}
            adjustsFontSizeToFit
            minimumFontScale={0.75}
          >
            {title}
          </Text>
          {artist === undefined || artist === "" ? null : (
            <Text
              style={[TYPE.heading, styles.artist, { color: theme.textMuted }]}
              numberOfLines={1}
            >
              {artist}
            </Text>
          )}
          <Text style={[TYPE.meta, styles.meta, { color: theme.textMuted }]} numberOfLines={1}>
            {meta}
          </Text>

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

        <View style={styles.rightColumn}>
          <TVFocusGuideView autoFocus style={styles.rightScroll}>
            <FlatList
              data={tracks}
              keyExtractor={(track, index) => `${track.id}:${String(index)}`}
              showsVerticalScrollIndicator={false}
              contentContainerStyle={styles.rightContent}
              renderItem={({ item: track, index }) => {
                const subtitle = trackArtistSubtitle(creditText(track), albumArtist);

                return (
                  <FocusRow
                    leadingImageUrl={
                      showTrackArt
                        ? (artSource(mediaUrl, track.artUrl, THUMB_ART_PX)?.uri ?? null)
                        : undefined
                    }
                    leadingText={showTrackArt ? undefined : String(index + 1)}
                    title={track.title}
                    subtitle={subtitle}
                    detail={formatClock(track.durationMs)}
                    playing={nowPlaying?.trackId === track.id}
                    accessibilityLabel={
                      showTrackArt
                        ? undefined
                        : subtitle === undefined
                          ? `${String(index + 1)}, ${track.title}`
                          : `${String(index + 1)}, ${track.title}, ${subtitle}`
                    }
                    onPress={() => playFrom(index)}
                  />
                );
              }}
            />
          </TVFocusGuideView>
          <ListEndFade />
        </View>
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
    width: COVER_SIZE,
    marginLeft: TV_MARGIN_X,
    paddingTop: TOP_OFFSET,
  },
  coverShadow: {
    width: COVER_SIZE,
    height: COVER_SIZE,
    borderRadius: COVER_RADIUS,
    shadowColor: "#000000",
    shadowOpacity: 0.6,
    shadowRadius: 36,
    shadowOffset: { width: 0, height: 20 },
  },
  coverWrap: {
    width: COVER_SIZE,
    height: COVER_SIZE,
    borderRadius: COVER_RADIUS,
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
  },
  cubeWrap: {
    width: COVER_SIZE,
    height: COVER_SIZE,
  },
  cover: {
    width: "100%",
    height: "100%",
  },
  title: {
    marginTop: 24,
  },
  artist: {
    marginTop: 6,
  },
  meta: {
    marginTop: 4,
  },
  actions: {
    marginTop: 24,
    flexDirection: "row",
    gap: 16,
  },
  rightColumn: {
    flex: 1,
    marginLeft: COLUMN_GAP - ROW_BLEED,
  },
  rightScroll: {
    flex: 1,
  },
  rightContent: {
    paddingTop: TOP_OFFSET,
    paddingBottom: LIST_END_ROOM,
    paddingLeft: ROW_BLEED,
    paddingRight: TV_MARGIN_X,
  },
});
