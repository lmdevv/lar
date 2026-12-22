import { useAllPages } from "@lar-media/mobile-core/pages";
import { useBroadcast, useRadioLibrary, type SavedStation } from "@lar-media/player/radio";
import { AudioLines, CirclePlus, X } from "lucide-react-native";
import { useEffect, useState } from "react";
import { ActivityIndicator, Keyboard, Modal, Pressable, View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { Image } from "expo-image";

import { StationArt } from "@/components/playback/live-radio";
import { Icon } from "@/components/ui/icon";
import { IconButton } from "@/components/ui/icon-button";
import { SectionHeader } from "@/components/ui/section-header";
import { Text } from "@/components/ui/text";
import { stationMatches } from "@/lib/radio-search";
import { useMusic } from "@/lib/platform";
import { StationRow, StationEditor } from "./station";

import jazz from "../../../../../../brand/radio/jazz.svg";
import ambient from "../../../../../../brand/radio/ambient.svg";
import soul from "../../../../../../brand/radio/soul.svg";
import indie from "../../../../../../brand/radio/indie.svg";

const genres = [
  { title: "Jazz", background: "#192e84", cover: jazz },
  { title: "Ambient", background: "#15453d", cover: ambient },
  { title: "Soul", background: "#a93924", cover: soul },
  { title: "Indie", background: "#513478", cover: indie },
] as const;

type Genre = (typeof genres)[number];

function Explore({ select }: { readonly select: (genre: Genre) => void }) {
  return (
    <>
      <SectionHeader title="Explore stations" first />
      <View className="-mx-1.5 flex-row flex-wrap gap-y-3">
        {genres.map((genre) => (
          <View key={genre.title} className="w-1/2 px-1.5 tablet:w-1/4">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={genre.title}
              onPress={() => {
                Keyboard.dismiss();
                select(genre);
              }}
              style={{ backgroundColor: genre.background }}
              className="min-h-24 justify-end overflow-hidden rounded-xl p-3 active:opacity-70"
            >
              <View className="absolute -right-2 -top-2 rotate-12 overflow-hidden rounded-lg">
                <Image source={genre.cover} style={{ width: 74, height: 74 }} accessible={false} />
              </View>
              <Text tone="overArt" variant="subheading">
                {genre.title}
              </Text>
            </Pressable>
          </View>
        ))}
      </View>
    </>
  );
}

/** Search saved names and merge station grants with matching directory entries. */
export function RadioSearch({ query }: { readonly query: string }) {
  const live = useBroadcast();
  const [genre, setGenre] = useState<Genre | null>(null);
  const [edit, setEdit] = useState<SavedStation | null>(null);

  const stations = useAllPages(
    useMusic().radio.list,
    (paginationOpts) => ({ paginationOpts }),
    100,
  );

  const library = useRadioLibrary(stations.status === "ready" ? stations.rows : null);
  const { canManage, search } = library;
  const explore = query === "" && genre === null;
  const remote = !explore && canManage;

  useEffect(() => {
    if (remote) void search(query, genre?.title);
  }, [remote, search, query, genre]);

  if (explore && canManage) return <Explore select={setGenre} />;

  if (stations.status === "ready" && stations.next.kind === "failed")
    return (
      <Text tone="danger" accessibilityRole="alert">
        {stations.next.message}
      </Text>
    );

  if (stations.status === "failed")
    return (
      <Text tone="danger" accessibilityRole="alert">
        {stations.message}
      </Text>
    );

  if (stations.status !== "ready" || stations.next.kind !== "done")
    return <ActivityIndicator className="py-5" />;
  const matches = stationMatches(stations.rows, remote ? (library.results ?? []) : [], query);
  const saved = explore ? stations.rows : matches.library;

  const loading =
    remote && (library.searching || (library.searchError === null && library.results === null));

  return (
    <>
      {genre !== null ? (
        <View className="flex-row items-center justify-between pt-2">
          <Text variant="bodyStrong">{genre.title}</Text>
          <IconButton icon={X} label="Clear genre" onPress={() => setGenre(null)} />
        </View>
      ) : null}
      {library.error !== null ? (
        <Text tone="danger" accessibilityRole="alert">
          {library.error}
        </Text>
      ) : null}
      {saved.length > 0 ? <SectionHeader title="In your library" first /> : null}
      {saved.map((station) => (
        <StationRow
          key={station.id}
          station={station}
          edit={() => setEdit(station)}
          library={library}
        />
      ))}
      {loading ? <ActivityIndicator className="py-5" /> : null}
      {remote && library.searchError !== null ? (
        <View className="gap-3 py-5">
          <Text tone="danger" accessibilityRole="alert">
            {library.searchError}
          </Text>
          <Pressable accessibilityRole="button" onPress={() => void search(query, genre?.title)}>
            <Text tone="accent">Retry</Text>
          </Pressable>
        </View>
      ) : null}
      {matches.directory.length > 0 ? <SectionHeader title="Radio Browser" /> : null}
      {matches.directory.map((entry) => {
        const current = live?.station.stationuuid === entry.stationuuid ? live : null;
        const playing = current?.canPause === true;

        const detail = [entry.country, entry.codec, entry.bitrate ? entry.bitrate + " kbps" : null]
          .filter(Boolean)
          .join(" · ");

        return (
          <View
            key={entry.stationuuid}
            className="min-h-ios-72 flex-row items-center border-b border-border"
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={(playing ? "Pause " : "Preview ") + entry.name}
              accessibilityHint={detail}
              className="min-w-0 flex-1 flex-row items-center gap-3 py-3 active:opacity-60"
              onPress={() => {
                Keyboard.dismiss();

                if (current !== null) void current.toggle();
                else void library.preview(entry);
              }}
            >
              <StationArt
                stationuuid={entry.faviconUrl === null ? null : entry.stationuuid}
                name={entry.name}
              />
              <View className="min-w-0 flex-1">
                <View className="flex-row items-center gap-1">
                  <Text variant="bodyStrong" numberOfLines={1} className="shrink">
                    {entry.name}
                  </Text>
                  {playing ? <Icon icon={AudioLines} size="meta" tone="accent" /> : null}
                </View>
                <Text variant="secondary" tone="muted" numberOfLines={1}>
                  {detail}
                </Text>
              </View>
            </Pressable>
            <IconButton
              label={"Save " + entry.name}
              icon={CirclePlus}
              size="side"
              disabled={library.busy || library.pendingSaves.has(entry.stationuuid)}
              onPress={() => void library.save(entry)}
            />
          </View>
        );
      })}
      {saved.length === 0 &&
      matches.directory.length === 0 &&
      !loading &&
      (!remote || library.searchError === null) ? (
        <Text tone="muted" className="py-5">
          No stations found.
        </Text>
      ) : null}
      {edit !== null && canManage ? (
        <Modal animationType="slide" onRequestClose={() => setEdit(null)}>
          <SafeAreaProvider>
            <StationEditor library={library} station={edit} close={() => setEdit(null)} />
          </SafeAreaProvider>
        </Modal>
      ) : null}
    </>
  );
}
