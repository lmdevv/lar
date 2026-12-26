import { describeFailure } from "@lar-media/mobile-core/failure";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { TvTextField } from "@lar-media/tv-ui/field";
import { TV_MARGIN_X, TvLoading, TvMessage } from "@lar-media/tv-ui/layout";
import { TV_NAV_HEIGHT } from "@lar-media/tv-ui/nav";
import { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";

import { GridBackdrop, TitleGrid } from "@/components/title-grid";
import type { GridTitle } from "@/components/title-grid";

const DEBOUNCE_MS = 250;

const SEARCH_LIMIT = 30;

/** Finds titles by name. Shows what is new until there is something to look for. */
export default function SearchTab() {
  const platform = usePlatform();
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const [focused, setFocused] = useState<GridTitle | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setQuery(text.trim()), DEBOUNCE_MS);

    return () => clearTimeout(timer);
  }, [text]);

  const results = usePlatformQuery(
    platform.movies.titles.search,
    ...(query === "" ? (["skip"] as const) : ([{ query, limit: SEARCH_LIMIT }] as const)),
  );

  const home = usePlatformQuery(platform.movies.titles.home);

  const newest =
    home.status === "success"
      ? [...home.data.recentlyAddedMovies, ...home.data.recentlyAddedShows]
      : [];

  return (
    <View style={styles.screen}>
      <GridBackdrop title={focused ?? newest[0]} />
      <View style={styles.field}>
        <TvTextField
          icon="search"
          placeholder="Movies and shows"
          preferredFocus
          value={text}
          onChange={setText}
        />
      </View>

      {query === "" ? (
        <TitleGrid titles={newest} onFocusTitle={setFocused} />
      ) : results.status === "loading" ? (
        <TvLoading label="Searching" />
      ) : results.status === "error" ? (
        <TvMessage
          title="Search failed"
          description={describeFailure(results.error)}
          actions={[{ label: "Try again", onPress: results.retry }]}
        />
      ) : results.data.length === 0 ? (
        <TvMessage title={`No match for “${query}”`} />
      ) : (
        <TitleGrid titles={results.data} onFocusTitle={setFocused} />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    paddingTop: TV_NAV_HEIGHT + 8,
  },
  field: {
    marginHorizontal: TV_MARGIN_X,
    marginBottom: 12,
  },
});
