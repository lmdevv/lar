import { useAllPages } from "@lar-media/mobile-core/pages";
import { usePlatform } from "@lar-media/sdk/react";
import { TvLoading, TvMessage } from "@lar-media/tv-ui/layout";
import { TV_NAV_HEIGHT } from "@lar-media/tv-ui/nav";
import { router } from "expo-router";
import { useState } from "react";
import { StyleSheet, View } from "react-native";

import { GridBackdrop, TitleGrid } from "@/components/title-grid";
import type { GridTitle } from "@/components/title-grid";

/** The titles a person saved to watch. */
export default function MyListTab() {
  const platform = usePlatform();
  const list = useAllPages(platform.movies.myList.list, (paginationOpts) => ({ paginationOpts }));

  const [focused, setFocused] = useState<GridTitle | null>(null);

  if (list.status === "loading") return <TvLoading label="Loading My List" />;

  const failed =
    list.status === "failed" ? list : list.next.kind === "failed" ? list.next : undefined;

  if (list.status === "failed" || (failed !== undefined && list.rows.length === 0)) {
    return (
      <TvMessage
        title="My List did not load"
        description={failed?.message}
        actions={[{ label: "Try again", onPress: () => failed?.retry() }]}
      />
    );
  }

  if (list.rows.length === 0) {
    if (list.next.kind !== "done") return <TvLoading label="Loading My List" />;

    return (
      <TvMessage
        title="Nothing saved yet"
        actions={[{ label: "Browse Home", onPress: () => router.replace("/") }]}
      />
    );
  }

  return (
    <View style={styles.screen}>
      <GridBackdrop title={focused ?? list.rows[0]} />
      <TitleGrid
        titles={list.rows}
        takesFocus
        onFocusTitle={setFocused}
        onRetryMore={failed?.retry}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    paddingTop: TV_NAV_HEIGHT + 8,
  },
});
