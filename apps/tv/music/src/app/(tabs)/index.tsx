import { describeFailure } from "@lar-media/mobile-core/failure";
import { creditText } from "@lar-media/music-core/credits";
import { artSource } from "@lar-media/music-core/media-url";
import { homeShelves, localDay, mixId } from "@lar-media/player/home-shelves";
import type { HomeShelf, Mix } from "@lar-media/player/home-shelves";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { TV_MARGIN_X, TvLoading, TvMessage } from "@lar-media/tv-ui/layout";
import { FocusArt, FocusShelf } from "@lar-media/tv-ui/shelf";
import { useTvTheme } from "@lar-media/tv-ui/theme";
import { TYPE } from "@lar-media/tv-ui/type";
import { router, usePathname } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ComponentRef } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";

import { SongGridShelf } from "@/components/song-grid-shelf";
import { useSetHomeAmbient } from "@/components/tabs-ambient";
import { albumRoute, artistRoute } from "@/lib/routes";
import { firstShelfArtUrl, orderHomeShelves } from "@/lib/shelves";
import { useTvPlayer } from "@/player/tv-player";

const CARD_ART_PX = 512;

const HOME_TOP = 152;

const HOME_COVER_SIZE = 264;

const SHELF_GAP = 24;

const AMBIENT_DEBOUNCE_MS = 250;

const SHELF_TITLES: Readonly<Record<HomeShelf["kind"], string>> = {
  rotation: "Back in rotation",
  onRepeat: "On repeat",
  topArtists: "Top artists",
  mixes: "Made for you",
  added: "Recently added",
  forgotten: "Forgotten favorites",
  neverPlayed: "Never played",
};

/** Home shelves straight on the shared ambient backdrop, which follows focus. */
export default function MusicHomeRoute() {
  const theme = useTvTheme();
  const platform = usePlatform();
  const { mediaUrl, nowPlaying, play } = useTvPlayer();
  const setHomeAmbient = useSetHomeAmbient();
  const scroller = useRef<ComponentRef<typeof ScrollView>>(null);
  const offsets = useRef(new Map<string, number>());
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Counts mixes asked for, so one that answers after a newer ask or off Home is dropped. */
  const mixAsked = useRef(0);
  /** Once something here had focus, an item that becomes first later does not take it. */
  const [entered, setEntered] = useState(false);
  const pathname = usePathname();
  const [mixError, setMixError] = useState<string | null>(null);

  const homeQuery = usePlatformQuery(platform.music.library.home, {});
  const personalQuery = usePlatformQuery(platform.music.library.personal, {});

  const personal = personalQuery.status === "success" ? personalQuery.data : undefined;

  const shelves = useMemo(() => {
    if (homeQuery.status !== "success") return [];

    return orderHomeShelves(homeShelves(homeQuery.data, personal));
  }, [homeQuery, personal]);

  const initialAmbient = useMemo(
    () => firstShelfArtUrl(mediaUrl, shelves, CARD_ART_PX),
    [mediaUrl, shelves],
  );

  useEffect(() => {
    if (!entered && initialAmbient !== undefined) {
      setHomeAmbient(initialAmbient);
    }
  }, [entered, initialAmbient, setHomeAmbient]);

  useEffect(() => {
    return () => {
      mixAsked.current += 1;
    };
  }, [pathname]);

  useEffect(
    () => () => {
      if (debounceTimer.current !== null) clearTimeout(debounceTimer.current);
    },
    [],
  );

  if (homeQuery.status === "loading") return <TvLoading label="Loading your music" />;

  if (homeQuery.status === "error") {
    return (
      <TvMessage
        title="Home did not load"
        description={describeFailure(homeQuery.error)}
        actions={[{ label: "Try again", onPress: homeQuery.retry }]}
      />
    );
  }

  if (homeQuery.data.stats.tracks === 0 || shelves.length === 0) {
    return (
      <TvMessage title="Nothing here yet" description="Add a music folder from Lar on the web." />
    );
  }

  const focusItem = (shelfKind: string, imageUrl: string | undefined) => {
    setEntered(true);
    setMixError(null);
    scroller.current?.scrollTo({ y: offsets.current.get(shelfKind) ?? 0, animated: true });

    if (debounceTimer.current !== null) clearTimeout(debounceTimer.current);

    debounceTimer.current = setTimeout(() => {
      setHomeAmbient(imageUrl);
    }, AMBIENT_DEBOUNCE_MS);
  };

  const playMix = async (mix: Mix) => {
    const asked = mixAsked.current + 1;

    mixAsked.current = asked;
    setMixError(null);

    try {
      const result = await platform.music.library.mix({
        kind: mix.kind,
        key: mix.key,
        day: localDay(Date.now()),
      });

      if (mixAsked.current !== asked) return;

      if (result.trackIds.length === 0) {
        setMixError(`${mix.title} has no songs right now`);

        return;
      }

      void play(result.trackIds, 0, false);
      router.push("/now-playing");
    } catch (error) {
      if (mixAsked.current === asked) setMixError(describeFailure(error));
    }
  };

  return (
    <ScrollView
      ref={scroller}
      style={styles.scroll}
      showsVerticalScrollIndicator={false}
      contentContainerStyle={styles.shelves}
    >
      {shelves.map((shelf, shelfIndex) => {
        const title = SHELF_TITLES[shelf.kind];

        if (shelf.kind === "rotation" || shelf.kind === "added" || shelf.kind === "neverPlayed") {
          return (
            <FocusShelf
              key={shelf.kind}
              title={title}
              items={shelf.albums}
              keyExtractor={(album) => album.id}
              onOffset={(y) => offsets.current.set(shelf.kind, y)}
              renderItem={(album, itemIndex) => {
                const imageUrl = artSource(mediaUrl, album.artUrl, CARD_ART_PX)?.uri;
                const artist = creditText(album).trim();

                return (
                  <FocusArt
                    title={album.title}
                    subtitle={artist === "" ? undefined : artist}
                    imageUrl={imageUrl}
                    width={HOME_COVER_SIZE}
                    height={HOME_COVER_SIZE}
                    caption="below"
                    preferredFocus={!entered && shelfIndex === 0 && itemIndex === 0}
                    onFocus={() => focusItem(shelf.kind, imageUrl)}
                    onPress={() => router.push(albumRoute(album.id))}
                  />
                );
              }}
            />
          );
        }

        if (shelf.kind === "topArtists") {
          return (
            <FocusShelf
              key={shelf.kind}
              title={title}
              items={shelf.artists}
              keyExtractor={(artist) => artist.id}
              onOffset={(y) => offsets.current.set(shelf.kind, y)}
              renderItem={(artist, itemIndex) => {
                const imageUrl = artSource(mediaUrl, artist.artUrl, CARD_ART_PX)?.uri;

                return (
                  <FocusArt
                    title={artist.name}
                    imageUrl={imageUrl}
                    width={HOME_COVER_SIZE}
                    height={HOME_COVER_SIZE}
                    caption="below"
                    round
                    preferredFocus={!entered && shelfIndex === 0 && itemIndex === 0}
                    onFocus={() => focusItem(shelf.kind, imageUrl)}
                    onPress={() => router.push(artistRoute(artist.id))}
                  />
                );
              }}
            />
          );
        }

        if (shelf.kind === "mixes") {
          return (
            <View
              key={shelf.kind}
              onLayout={(event) => offsets.current.set(shelf.kind, event.nativeEvent.layout.y)}
            >
              <FocusShelf
                title={title}
                items={shelf.mixes}
                keyExtractor={mixId}
                renderItem={(mix, itemIndex) => {
                  const imageUrl = artSource(mediaUrl, mix.artUrl, CARD_ART_PX)?.uri;

                  return (
                    <FocusArt
                      title={mix.title}
                      imageUrl={imageUrl}
                      width={HOME_COVER_SIZE}
                      height={HOME_COVER_SIZE}
                      caption="below"
                      preferredFocus={!entered && shelfIndex === 0 && itemIndex === 0}
                      onFocus={() => focusItem(shelf.kind, imageUrl)}
                      onPress={() => {
                        void playMix(mix);
                      }}
                    />
                  );
                }}
              />
              {mixError === null ? null : (
                <Text
                  style={[TYPE.meta, styles.mixError, { color: theme.textMuted }]}
                  numberOfLines={1}
                >
                  {mixError}
                </Text>
              )}
            </View>
          );
        }

        const trackIds = shelf.songs.map((song) => song.id);

        return (
          <SongGridShelf
            key={shelf.kind}
            title={title}
            songs={shelf.songs}
            mediaUrl={mediaUrl}
            playingTrackId={nowPlaying?.trackId}
            preferredFirst={!entered && shelfIndex === 0}
            onOffset={(y) => offsets.current.set(shelf.kind, y)}
            onFocusSong={(imageUrl) => focusItem(shelf.kind, imageUrl)}
            onPlaySong={(index) => {
              void play(trackIds, index);
              router.push("/now-playing");
            }}
          />
        );
      })}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: {
    flex: 1,
    marginTop: HOME_TOP,
  },
  shelves: {
    paddingBottom: 480,
    gap: SHELF_GAP,
  },
  mixError: {
    marginLeft: TV_MARGIN_X,
    marginRight: TV_MARGIN_X,
  },
});
