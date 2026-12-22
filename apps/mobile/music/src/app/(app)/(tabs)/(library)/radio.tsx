import { useAllPages } from "@lar-media/mobile-core/pages";
import { useRadioLibrary, type SavedStation } from "@lar-media/player/radio";
import { Grid2X2, List, Plus, Search } from "lucide-react-native";
import { useState } from "react";
import { View } from "react-native";

import { StationTabs, StationEditor, StationRow } from "@/components/browse/station";
import { useRequestSearch } from "@/components/browse/search-activation";
import { useOpenPlace } from "@/components/shell/open-place";
import { IconButton } from "@/components/ui/icon-button";
import { Page } from "@/components/ui/page";
import { Text } from "@/components/ui/text";
import { useMaybeMe } from "@/session/me";
import { useMusic } from "@/lib/platform";
import { readValue, writeValue } from "@/lib/secure-storage";
import { DESTINATIONS } from "@/lib/shell-layout";

const RADIO_VIEW_KEY = "music.radio-view";

const filters = [
  { label: "All stations", value: "all" },
  { label: "Favorites", value: "favorites" },
  { label: "Recent", value: "recent" },
] as const;

/** Saved radio stations for this listener. */
export default function RadioPage() {
  const me = useMaybeMe();

  if (me?.role === "guest")
    return (
      <Page title="Radio">
        <Text>Radio is available to household members.</Text>
      </Page>
    );

  return <Stations />;
}

function Stations() {
  const library = useRadioLibrary();
  const paged = useAllPages(useMusic().radio.list, (paginationOpts) => ({ paginationOpts }), 100);
  const stations = paged.status === "ready" ? paged.rows : [];
  const [editing, setEditing] = useState<SavedStation | null | undefined>();
  const [grid, setGrid] = useState(() => readValue(RADIO_VIEW_KEY) === "covers");
  const openPlace = useOpenPlace();
  const request = useRequestSearch();
  const [filter, setFilter] = useState<(typeof filters)[number]["value"]>("all");

  const rows = {
    all: stations,
    recent: library.recent,
    favorites: stations.filter((row) => row.favorite),
  }[filter];

  const empty = {
    all: "No saved stations yet.",
    favorites: "Tap a heart to add a favorite.",
    recent: "Stations you play will appear here.",
  }[filter];

  if (editing !== undefined && library.canManage)
    return (
      <StationEditor station={editing} library={library} close={() => setEditing(undefined)} />
    );

  return (
    <Page
      title="Radio"
      trailing={
        <>
          <IconButton
            label="Find stations"
            icon={Search}
            size="side"
            onPress={() => {
              request("radio");
              openPlace(DESTINATIONS.search);
            }}
          />
          {library.canManage ? (
            <IconButton label="Add station" icon={Plus} onPress={() => setEditing(null)} />
          ) : null}
        </>
      }
    >
      <View className="flex-row items-center">
        <View className="flex-1">
          <StationTabs label="Station list" options={filters} value={filter} onChange={setFilter} />
        </View>
        <IconButton
          label={grid ? "Show station list" : "Show station covers"}
          size="inline"
          tone="muted"
          icon={grid ? List : Grid2X2}
          onPress={() =>
            setGrid((current) => {
              const next = !current;
              writeValue(RADIO_VIEW_KEY, next ? "covers" : "list");

              return next;
            })
          }
        />
      </View>
      {library.error !== null ? (
        <Text accessibilityRole="alert" tone="danger">
          {library.error}
        </Text>
      ) : null}
      {paged.status === "failed" ? <Text tone="danger">{paged.message}</Text> : null}
      {rows.length === 0 && paged.status === "ready" ? (
        <Text className="py-5" tone="muted">
          {empty}
        </Text>
      ) : null}
      <View className={grid ? "-mx-2 flex-row flex-wrap gap-y-5 pt-4" : ""}>
        {rows.map((station) => (
          <View key={station.id} className={grid ? "w-1/2 px-2 tablet:w-1/4" : ""}>
            <StationRow
              grid={grid}
              station={station}
              library={library}
              edit={() => setEditing(station)}
            />
          </View>
        ))}
      </View>
    </Page>
  );
}
