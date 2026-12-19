import { useAllPages } from "@lar-media/mobile-core/pages";
import { useRadioLibrary, type SavedStation } from "@lar-media/player/radio";
import { File } from "expo-file-system";
import { Ellipsis, Heart, Play, Plus, Search } from "lucide-react-native";
import { useState } from "react";
import { ActionSheetIOS, Alert, Pressable, View } from "react-native";

import { StationArt } from "@/components/playback/live-radio";
import { Button } from "@/components/ui/button";
import { ChipGroup } from "@/components/ui/chip";
import { Field } from "@/components/ui/field";
import { IconButton } from "@/components/ui/icon-button";
import { Page } from "@/components/ui/page";
import { SectionHeader } from "@/components/ui/section-header";
import { Text } from "@/components/ui/text";
import { useMaybeMe } from "@/session/me";
import { useMusic } from "@/lib/platform";

const filters = [
  { label: "Stations", value: "all" },
  { label: "Favorites", value: "favorites" },
  { label: "Recent", value: "recent" },
] as const;

type Library = ReturnType<typeof useRadioLibrary>;

function Editor({
  library,
  station,
  close,
}: {
  readonly library: Library;
  readonly station: SavedStation | null;
  readonly close: () => void;
}) {
  const [name, setName] = useState(station?.name ?? "");
  const [url, setUrl] = useState("");
  const [artwork, setArtwork] = useState<string | null | undefined>();
  const cover = artwork === undefined ? (station?.artUrl ?? null) : artwork;

  const pickArtwork = async () => {
    try {
      const picked = await File.pickFileAsync({ mimeTypes: ["image/jpeg", "image/png"] });

      if (picked.canceled) return;
      const image = picked.result;

      // The station stores at most 32 KiB including the base64 expansion and data URL prefix.
      if (image.size > 24_000) {
        Alert.alert("Artwork is too large", "Choose a PNG or JPEG up to 24 KB.");

        return;
      }

      const data = await image.base64();
      const format = data.startsWith("iVBORw0KGgo") ? "png" : "jpeg";
      setArtwork("data:image/" + format + ";base64," + data);
    } catch {
      Alert.alert("Couldn’t open artwork", "Choose a PNG or JPEG from Files.");
    }
  };

  return (
    <Page title={station ? "Edit station" : "Add station"} onBack={close}>
      <Field label="Station name" maxLength={120} value={name} onChangeText={setName} />
      <Field
        label="Stream URL"
        keyboardType="url"
        autoCapitalize="none"
        placeholder="https://"
        value={url}
        onChangeText={setUrl}
        helper={
          station
            ? "Leave blank to keep the current stream."
            : "Enter an HTTP or HTTPS stream, M3U or PLS playlist."
        }
      />
      <View className="gap-3 pt-5">
        <View className="flex-row items-center gap-3">
          <StationArt url={cover} />
          <Button
            className="flex-1"
            label="Choose artwork"
            variant="secondary"
            onPress={() => void pickArtwork()}
          />
        </View>
        <Text variant="secondary" tone="muted">
          PNG or JPEG up to 24 KB.
        </Text>
        {cover !== null ? (
          <Button variant="secondary" label="Remove artwork" onPress={() => setArtwork(null)} />
        ) : null}
        {library.error !== null ? (
          <Text accessibilityRole="alert" tone="danger">
            {library.error}
          </Text>
        ) : null}
        <Button
          label="Save station"
          pending={library.busy}
          disabled={!name.trim() || (!station && !url.trim())}
          onPress={() =>
            void library.submit(station, name, url, artwork).then((saved) => {
              if (saved) close();

              return saved;
            })
          }
        />
        <Button label="Cancel" variant="secondary" onPress={close} />
      </View>
    </Page>
  );
}

function StationRow({
  station,
  library,
  edit,
}: {
  readonly station: SavedStation;
  readonly library: Library;
  readonly edit: () => void;
}) {
  const actions = [
    { title: "Edit station", run: edit },
    ...(station.ownerId === library.userId
      ? [
          { title: "Household can listen", run: () => library.share(station, "view") },
          { title: "Household can edit", run: () => library.share(station, "edit") },
          ...(station.shared
            ? [{ title: "Make private", run: () => library.share(station, "private") }]
            : []),
        ]
      : []),
    {
      title: "Remove station",
      run: () =>
        Alert.alert("Remove " + station.name + "?", undefined, [
          { text: "Cancel", style: "cancel" },
          { text: "Remove", style: "destructive", onPress: () => void library.remove(station) },
        ]),
    },
  ];

  return (
    <View className="flex-row items-center py-2">
      <Pressable
        className="min-w-0 flex-1 flex-row items-center gap-3"
        accessibilityRole="button"
        accessibilityLabel={"Play " + station.name}
        onPress={() => library.tune(station)}
      >
        <StationArt url={station.artUrl} />
        <View className="min-w-0 flex-1">
          <Text variant="bodyStrong" numberOfLines={1}>
            {station.name}
          </Text>
          <Text variant="secondary" tone="muted">
            {station.shared ? "Household" : "Private"}
          </Text>
        </View>
      </Pressable>
      <IconButton
        label={(station.favorite ? "Unfavorite " : "Favorite ") + station.name}
        icon={Heart}
        filled={station.favorite}
        tone={station.favorite ? "accent" : "muted"}
        onPress={() => void library.favorite(station)}
      />
      {library.canManage && station.canEdit ? (
        <IconButton
          label={"Manage " + station.name}
          icon={Ellipsis}
          onPress={() =>
            ActionSheetIOS.showActionSheetWithOptions(
              {
                title: station.name,
                options: [...actions.map((action) => action.title), "Cancel"],
                cancelButtonIndex: actions.length,
                destructiveButtonIndex: actions.length - 1,
              },
              (index) => actions[index]?.run(),
            )
          }
        />
      ) : null}
    </View>
  );
}

/** Internet radio from Lar's directory and this listener's station grants. */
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
  const [query, setQuery] = useState("");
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
    return <Editor station={editing} library={library} close={() => setEditing(undefined)} />;
  const search = () => void library.search(query);

  return (
    <Page
      title="Radio"
      trailing={
        library.canManage ? (
          <IconButton label="Add station" icon={Plus} onPress={() => setEditing(null)} />
        ) : null
      }
    >
      {library.canManage ? (
        <View className="gap-3">
          <Field
            label="Search stations"
            placeholder="Station name"
            value={query}
            onChangeText={setQuery}
            returnKeyType="search"
            onSubmitEditing={search}
            clearButtonMode="while-editing"
          />
          <Button
            label="Search Radio Browser"
            icon={Search}
            pending={library.busy}
            onPress={search}
          />
          {library.results?.length === 0 ? <Text tone="muted">No stations found.</Text> : null}
          {library.results?.map((entry) => {
            const saved = stations.find((row) => row.stationuuid === entry.stationuuid);

            return (
              <View key={entry.stationuuid} className="flex-row items-center gap-2 py-2">
                <StationArt url={null} />
                <View className="min-w-0 flex-1">
                  <Text variant="bodyStrong" numberOfLines={2}>
                    {entry.name}
                  </Text>
                  <Text variant="secondary" tone="muted" numberOfLines={1}>
                    {[entry.country, entry.codec, entry.bitrate ? entry.bitrate + " kbps" : null]
                      .filter(Boolean)
                      .join(" · ")}
                  </Text>
                </View>
                <IconButton
                  icon={Play}
                  filled
                  label={(saved ? "Play " : "Preview ") + entry.name}
                  onPress={() => (saved ? library.tune(saved) : void library.preview(entry))}
                />
                {saved ? (
                  <Text variant="label" tone="muted">
                    Saved
                  </Text>
                ) : (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={"Save " + entry.name}
                    className="p-3"
                    onPress={() => void library.save(entry)}
                  >
                    <Text variant="bodyStrong" tone="accent">
                      Save
                    </Text>
                  </Pressable>
                )}
              </View>
            );
          })}
        </View>
      ) : null}
      {library.error !== null ? (
        <Text accessibilityRole="alert" tone="danger">
          {library.error}
        </Text>
      ) : null}
      <SectionHeader title="Your radio" />
      <ChipGroup options={filters} label="Station list" value={filter} onChange={setFilter} />
      {paged.status === "failed" ? <Text tone="danger">{paged.message}</Text> : null}
      {rows.length === 0 && paged.status === "ready" ? (
        <Text className="py-5" tone="muted">
          {empty}
        </Text>
      ) : null}
      {rows.map((station) => (
        <StationRow
          key={station.id}
          library={library}
          station={station}
          edit={() => setEditing(station)}
        />
      ))}
    </Page>
  );
}
