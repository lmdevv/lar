import { useServer } from "@lar-media/mobile-core/connection";
import { describeFailure } from "@lar-media/mobile-core/failure";
import { useAllPages } from "@lar-media/mobile-core/pages";
import { artworkUrl } from "@lar-media/movies-core/artwork";
import { asTitleId } from "@lar-media/movies-core/catalog";
import type { TitleDetail, TitleId } from "@lar-media/movies-core/catalog";
import { episodeCode, facts, formatRuntime, progressFraction } from "@lar-media/movies-core/format";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { TvArtBackdrop } from "@lar-media/tv-ui/backdrop";
import { CONTROL_BLEED, FocusButton } from "@lar-media/tv-ui/controls";
import { TV_MARGIN_X, TV_MARGIN_Y, TvLoading, TvMessage, TvScreen } from "@lar-media/tv-ui/layout";
import { FocusArt, FocusShelf } from "@lar-media/tv-ui/shelf";
import { useTvTheme } from "@lar-media/tv-ui/theme";
import { TYPE } from "@lar-media/tv-ui/type";
import { router, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { ScrollView, StyleSheet, Text, TVFocusGuideView, View } from "react-native";

import { ACTIONS_HEIGHT, TitleBilling, TitleStage } from "@/components/stage";
import type { Billing } from "@/components/stage";
import { watchRoute } from "@/lib/routes";
import { canResume, genreLine, playLabel, titleFacts } from "@/lib/title-facts";

/** How many names a cast line holds. One name alone would say little. */
const CREDITED = 4;

function Actions({
  title,
  concealed = false,
  onFocus,
}: {
  readonly title: TitleDetail;
  /** Keeps the actions reachable but out of sight while an episode has the stage. */
  readonly concealed?: boolean;
  readonly onFocus?: () => void;
}) {
  const platform = usePlatform();
  const [listBusy, setListBusy] = useState(false);
  const [listFailed, setListFailed] = useState(false);
  const listAction = title.inMyList ? "Remove from My List" : "Add to My List";

  const toggleMyList = async () => {
    setListBusy(true);
    setListFailed(false);

    try {
      await platform.movies.myList[title.inMyList ? "remove" : "add"]({ titleId: title.id });
    } catch {
      setListFailed(true);
    } finally {
      setListBusy(false);
    }
  };

  return (
    <TVFocusGuideView autoFocus style={styles.actions}>
      <FocusButton
        label={playLabel(title)}
        icon="play"
        rank="primary"
        preferredFocus
        concealed={concealed}
        onFocus={onFocus}
        onPress={() =>
          router.push(watchRoute({ titleId: title.id, episodeId: title.nextEpisode?.id }))
        }
      />
      {title.kind === "movie" && title.progress !== null && canResume(title.progress) ? (
        <FocusButton
          label="Start over"
          icon="restart"
          rank="quiet"
          concealed={concealed}
          onFocus={onFocus}
          onPress={() => router.push(watchRoute({ titleId: title.id, fromStart: true }))}
        />
      ) : null}
      <FocusButton
        label={listFailed ? "Not saved" : "My List"}
        icon={title.inMyList ? "check" : "plus"}
        rank="quiet"
        selected={title.inMyList}
        accessibilityLabel={listFailed ? `Not saved. ${listAction}` : listAction}
        disabled={listBusy}
        concealed={concealed}
        onFocus={onFocus}
        onPress={() => {
          void toggleMyList();
        }}
      />
    </TVFocusGuideView>
  );
}

function Movie({ title }: { readonly title: TitleDetail }) {
  const theme = useTvTheme();
  const server = useServer();
  const cast = title.cast.slice(0, CREDITED).map(({ name }) => name);

  return (
    <>
      <TvArtBackdrop
        extent="full"
        imageUrl={artworkUrl(server.mediaUrl, title.artwork.backdrop, "backdrop")}
      />
      <View style={styles.movie}>
        <TitleBilling
          billing={{
            title,
            facts: facts(titleFacts(title), genreLine(title)),
            detail: title.overview ?? undefined,
          }}
          detailLines={4}
        />
        {cast.length < 2 ? null : (
          <Text
            style={[TYPE.meta, styles.cast, { color: theme.textSubtle }]}
            numberOfLines={1}
            accessibilityLabel={`Starring ${cast.join(", ")}`}
          >
            {cast.join(", ")}
          </Text>
        )}
        <Actions title={title} />
      </View>
    </>
  );
}

type EpisodePages = ReturnType<typeof useEpisodes>;

type Episode = Extract<EpisodePages, { readonly status: "ready" }>["rows"][number];

const useEpisodes = (titleId: TitleId, seasonNumber: number | null) => {
  const platform = usePlatform();

  return useAllPages(
    platform.movies.titles.episodes,
    seasonNumber === null
      ? "skip"
      : (paginationOpts) => ({ titleId, seasonNumber, paginationOpts }),
  );
};

function Episodes({
  titleId,
  episodes,
  heading,
  onFocusEpisode,
}: {
  readonly titleId: TitleId;
  readonly episodes: EpisodePages;
  /** Names the season when there is only one to show. */
  readonly heading: string | undefined;
  readonly onFocusEpisode: (episode: Episode) => void;
}) {
  const server = useServer();

  if (episodes.status === "loading") return <TvLoading label="Loading episodes" />;

  if (episodes.status === "failed") {
    return (
      <TvMessage
        title="Episodes did not load"
        description={episodes.message}
        actions={[{ label: "Try again", onPress: episodes.retry }]}
      />
    );
  }

  return (
    <FocusShelf
      title={heading}
      items={episodes.rows}
      onRetryMore={episodes.next.kind === "failed" ? episodes.next.retry : undefined}
      keyExtractor={(episode) => episode.id}
      renderItem={(episode) => (
        <FocusArt
          title={`${String(episode.episodeNumber)}. ${episode.name}`}
          subtitle={episode.runtimeMs === null ? undefined : formatRuntime(episode.runtimeMs)}
          caption="below"
          imageUrl={artworkUrl(server.mediaUrl, episode.still, "card")}
          width={416}
          height={234}
          progress={progressFraction(episode.progress)}
          onFocus={() => onFocusEpisode(episode)}
          onPress={() => router.push(watchRoute({ titleId, episodeId: episode.id }))}
        />
      )}
    />
  );
}

function Show({ title }: { readonly title: TitleDetail }) {
  const [chosenSeason, setChosenSeason] = useState<number | null>(null);
  const [focused, setFocused] = useState<Episode | null>(null);

  const season =
    chosenSeason ?? title.nextEpisode?.seasonNumber ?? title.seasons[0]?.seasonNumber ?? null;

  const episodes = useEpisodes(title.id, season);

  const billing: Billing =
    focused === null
      ? {
          title,
          facts: titleFacts(title, title.seasons.length),
          detail: title.overview ?? undefined,
        }
      : {
          title,
          facts: facts(
            episodeCode(focused),
            focused.name,
            focused.runtimeMs === null ? null : formatRuntime(focused.runtimeMs),
          ),
          detail: focused.overview ?? undefined,
        };

  return (
    <TitleStage
      billing={billing}
      detailLines={3}
      settle={focused === null ? 0 : ACTIONS_HEIGHT}
      shelves={
        <>
          {title.seasons.length > 1 ? (
            <TVFocusGuideView autoFocus>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.seasons}
              >
                {title.seasons.map(({ id, name, seasonNumber }) => (
                  <FocusButton
                    key={id}
                    label={name}
                    muted={seasonNumber !== season}
                    selected={seasonNumber === season}
                    onPress={() => {
                      setChosenSeason(seasonNumber);
                      setFocused(null);
                    }}
                  />
                ))}
              </ScrollView>
            </TVFocusGuideView>
          ) : null}

          {season === null ? null : (
            <Episodes
              titleId={title.id}
              episodes={episodes}
              heading={title.seasons.length === 1 ? title.seasons[0]?.name : undefined}
              onFocusEpisode={setFocused}
            />
          )}
        </>
      }
    >
      <Actions title={title} concealed={focused !== null} onFocus={() => setFocused(null)} />
    </TitleStage>
  );
}

function TitleScreen({ titleId }: { readonly titleId: TitleId }) {
  const platform = usePlatform();
  const detail = usePlatformQuery(platform.movies.titles.get, { titleId });

  if (detail.status === "loading") return <TvLoading label="Loading title" />;

  if (detail.status === "error") {
    return (
      <TvMessage
        title="This title did not load"
        description={describeFailure(detail.error)}
        actions={[{ label: "Try again", onPress: detail.retry }]}
      />
    );
  }

  return detail.data.kind === "show" ? <Show title={detail.data} /> : <Movie title={detail.data} />;
}

/** A movie or show: what it is, and how to start it. */
export default function TitleRoute() {
  const { titleId = "" } = useLocalSearchParams<{ readonly titleId?: string }>();

  return (
    <TvScreen>
      {titleId === "" ? (
        <TvMessage
          title="Title not found"
          actions={[{ label: "Go back", onPress: () => router.back() }]}
        />
      ) : (
        <TitleScreen key={titleId} titleId={asTitleId(titleId)} />
      )}
    </TvScreen>
  );
}

const styles = StyleSheet.create({
  actions: {
    marginTop: 28,
    flexDirection: "row",
    gap: 16,
  },
  movie: {
    flex: 1,
    paddingHorizontal: TV_MARGIN_X,
    paddingBottom: TV_MARGIN_Y + 20,
    justifyContent: "flex-end",
  },
  cast: {
    marginTop: 14,
    width: 860,
  },
  seasons: {
    paddingHorizontal: TV_MARGIN_X - CONTROL_BLEED,
    gap: 8,
  },
});
