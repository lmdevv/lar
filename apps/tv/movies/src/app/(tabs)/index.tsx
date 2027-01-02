import { useServer } from "@lar-media/mobile-core/connection";
import { describeFailure } from "@lar-media/mobile-core/failure";
import { artworkUrl } from "@lar-media/movies-core/artwork";
import type { ContinueWatchingItem, Home, TitleCard } from "@lar-media/movies-core/catalog";
import { episodeCode, facts, progressFraction, progressLabel } from "@lar-media/movies-core/format";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { FocusButton } from "@lar-media/tv-ui/controls";
import { TvLoading, TvMessage } from "@lar-media/tv-ui/layout";
import { FocusArt, FocusShelf } from "@lar-media/tv-ui/shelf";
import { router } from "expo-router";
import { useRef, useState } from "react";
import type { ComponentRef } from "react";
import { ScrollView, StyleSheet, TVFocusGuideView } from "react-native";

import { ACTIONS_HEIGHT, TitleStage } from "@/components/stage";
import type { Billing } from "@/components/stage";
import { titleRoute, watchRoute } from "@/lib/routes";
import { genreLine, playLabel, titleFacts } from "@/lib/title-facts";

const billTitle = (title: TitleCard): Billing => ({
  title,
  facts: titleFacts(title),
  detail: genreLine(title),
});

const billContinue = (item: ContinueWatchingItem): Billing => ({
  title: item.title,
  facts:
    item.episode === null
      ? titleFacts(item.title)
      : facts(episodeCode(item.episode), item.episode.name),
  detail: progressLabel(item.progress) ?? "",
});

const SHELVES = [
  ["recentlyAddedMovies", "New movies"],
  ["recentlyAddedShows", "New shows"],
  ["myList", "My List"],
] as const satisfies ReadonlyArray<readonly [keyof Home, string]>;

/** The piece of artwork in focus, by its place on Home. */
interface Focused {
  readonly shelf: "continue" | (typeof SHELVES)[number][0];
  readonly key: string;
}

const continueKey = (item: ContinueWatchingItem): string =>
  `${item.title.id}:${item.episode?.id ?? ""}`;

const billFocused = (home: Home, { shelf, key }: Focused): Billing | null => {
  if (shelf === "continue") {
    const item = home.continueWatching.find((candidate) => continueKey(candidate) === key);

    return item === undefined ? null : billContinue(item);
  }

  const title = home[shelf].find((candidate) => candidate.id === key);

  return title === undefined ? null : billTitle(title);
};

/** Lar Movies TV's Home: the title in focus over its artwork, and the shelves to pick it from. */
export default function HomeTab() {
  const server = useServer();
  const platform = usePlatform();
  const home = usePlatformQuery(platform.movies.titles.home);
  const [focused, setFocused] = useState<Focused | null>(null);
  const scroller = useRef<ComponentRef<typeof ScrollView>>(null);
  const offsets = useRef(new Map<string, number>());

  if (home.status === "loading") return <TvLoading label="Loading your library" />;

  if (home.status === "error") {
    return (
      <TvMessage
        title="Home did not load"
        description={describeFailure(home.error)}
        actions={[{ label: "Try again", onPress: home.retry }]}
      />
    );
  }

  const { featured, featuredDetail, continueWatching } = home.data;

  const headline: Billing | null =
    featured === null
      ? null
      : {
          title: featured,
          facts: titleFacts(featured, featuredDetail?.seasonCount),
          detail: featuredDetail?.overview ?? undefined,
        };

  const playsFeatured = featuredDetail === undefined ? "Play" : playLabel(featuredDetail);

  const firstTitle =
    continueWatching[0]?.title ??
    SHELVES.flatMap(([key]) => home.data[key]).find((title) => title !== featured);

  const staged =
    (focused === null ? null : billFocused(home.data, focused)) ??
    headline ??
    (firstTitle === undefined ? null : billTitle(firstTitle));

  if (staged === null) {
    return <TvMessage title="Nothing here yet" description="Add a library from Lar on the web." />;
  }

  const bill = (next: Focused) => {
    setFocused(next);
    scroller.current?.scrollTo({ y: offsets.current.get(next.shelf) ?? 0, animated: true });
  };

  return (
    <TitleStage
      billing={staged}
      detailLines={focused === null ? 2 : 1}
      settle={focused === null || featured === null ? 0 : ACTIONS_HEIGHT}
      shelves={
        <ScrollView
          ref={scroller}
          showsVerticalScrollIndicator={false}
          contentContainerStyle={styles.shelves}
        >
          <FocusShelf
            title="Continue watching"
            items={continueWatching}
            keyExtractor={continueKey}
            onOffset={(y) => offsets.current.set("continue", y)}
            renderItem={(item) => (
              <FocusArt
                title={item.title.name}
                caption="inside"
                accessibilityLabel={facts(item.title.name, billContinue(item).facts)}
                imageUrl={artworkUrl(
                  server.mediaUrl,
                  item.episode?.still ?? item.title.artwork.backdrop ?? item.title.artwork.poster,
                  "card",
                )}
                width={416}
                height={234}
                progress={progressFraction(item.progress)}
                onFocus={() => bill({ shelf: "continue", key: continueKey(item) })}
                onPress={() =>
                  router.push(watchRoute({ titleId: item.title.id, episodeId: item.episode?.id }))
                }
              />
            )}
          />
          {SHELVES.map(([key, label]) => (
            <FocusShelf
              key={key}
              title={label}
              items={home.data[key]}
              keyExtractor={(item) => item.id}
              onOffset={(y) => offsets.current.set(key, y)}
              renderItem={(item) => (
                <FocusArt
                  title={item.name}
                  imageUrl={artworkUrl(server.mediaUrl, item.artwork.poster, "poster")}
                  width={224}
                  height={336}
                  onFocus={() => bill({ shelf: key, key: item.id })}
                  onPress={() => router.push(titleRoute(item.id))}
                />
              )}
            />
          ))}
        </ScrollView>
      }
    >
      {featured === null ? null : (
        <TVFocusGuideView autoFocus style={styles.actions}>
          <FocusButton
            label={playsFeatured}
            icon="play"
            rank="primary"
            preferredFocus
            accessibilityLabel={`${playsFeatured}, ${featured.name}`}
            concealed={focused !== null}
            onFocus={() => setFocused(null)}
            onPress={() =>
              router.push(
                watchRoute({
                  titleId: featured.id,
                  episodeId: featuredDetail?.nextEpisode?.id,
                }),
              )
            }
          />
          <FocusButton
            label="Details"
            icon="info"
            rank="quiet"
            concealed={focused !== null}
            onFocus={() => setFocused(null)}
            onPress={() => router.push(titleRoute(featured.id))}
          />
        </TVFocusGuideView>
      )}
    </TitleStage>
  );
}

const styles = StyleSheet.create({
  shelves: {
    paddingBottom: 520,
    gap: 24,
  },
  actions: {
    marginTop: 28,
    flexDirection: "row",
    gap: 16,
  },
});
