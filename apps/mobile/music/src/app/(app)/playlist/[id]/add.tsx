import { PlaylistId } from "@lar-media/music-core/ids";
import type { TrackId } from "@lar-media/music-core/models";
import type { PlaylistDetail, Track } from "@lar-media/music-core/models";
import { creditText } from "@lar-media/music-core/credits";
import { describeFailure } from "@lar-media/mobile-core/failure";
import { FlashList } from "@shopify/flash-list";
import { useLocalSearchParams } from "expo-router";
import * as Haptics from "expo-haptics";
import { Plus, Search, X } from "lucide-react-native";
import { useDeferredValue, useState } from "react";
import { Pressable, TextInput, View } from "react-native";

import { ContentUnavailable } from "@/components/states/content-unavailable";
import { usePlaylist } from "@/components/playlists/use-playlist";
import { useTrackPages } from "@/components/playlists/use-track-pages";
import { Icon } from "@/components/ui/icon";
import { NavBar } from "@/components/ui/nav-bar";
import { Row, RowCheck } from "@/components/ui/row";
import { Text } from "@/components/ui/text";
import { useMusic, useRead } from "@/lib/platform";

const SEARCH_LIMIT = 50;

function SearchField({
  query,
  onChange,
}: {
  readonly query: string;
  readonly onChange: (query: string) => void;
}) {
  return (
    <View className="px-page pb-3">
      <View className="min-h-row-touch flex-row items-center gap-2 rounded-full bg-surface px-4">
        <Icon icon={Search} tone="muted" size="inline" />
        <TextInput
          value={query}
          onChangeText={onChange}
          placeholder="Songs, albums, or artists"
          accessibilityLabel="Search songs"
          autoCorrect={false}
          returnKeyType="search"
          clearButtonMode="never"
          maxFontSizeMultiplier={1.6}
          placeholderTextColorClassName="accent-text-muted"
          selectionColorClassName="accent-accent"
          className="flex-1 py-4 font-sans text-md text-text"
        />
        {query.length === 0 ? null : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Clear search"
            hitSlop={12}
            onPress={() => onChange("")}
            className="active:opacity-60"
          >
            <Icon icon={X} tone="muted" size="inline" />
          </Pressable>
        )}
      </View>
    </View>
  );
}

function Picker({ detail }: { readonly detail: PlaylistDetail }) {
  const playlistId = detail.playlist.id;
  const music = useMusic();
  const [query, setQuery] = useState("");
  const typed = useDeferredValue(query.trim());
  const songs = useTrackPages("tracks", { eager: false });

  const results = useRead(
    music.library.search,
    typed === "" ? "skip" : { query: typed, limit: SEARCH_LIMIT },
  );

  const [adding, setAdding] = useState<ReadonlySet<TrackId>>(new Set());
  const [failure, setFailure] = useState<string | null>(null);

  const inPlaylist = new Set(
    detail.items.flatMap((entry) => (entry.track === null ? [] : [entry.track.id])),
  );

  const tracks = typed === "" ? (songs?.tracks ?? []) : (results?.tracks ?? []);

  const addTrack = async (track: Track) => {
    if (inPlaylist.has(track.id) || adding.has(track.id)) return;
    setAdding((set) => new Set([...set, track.id]));
    setFailure(null);

    try {
      await music.playlists.addTracks({ playlistId, trackIds: [track.id] });
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    } catch (cause) {
      setFailure(cause instanceof Error ? describeFailure(cause) : "Couldn’t add that song.");
    } finally {
      setAdding((set) => new Set([...set].filter((id) => id !== track.id)));
    }
  };

  return (
    <View className="flex-1 bg-canvas">
      <NavBar title={`Add to ${detail.playlist.name}`} />
      <SearchField query={query} onChange={setQuery} />
      {failure === null ? null : (
        <Text variant="calloutMedium" tone="danger" className="px-page pb-2">
          {failure}
        </Text>
      )}
      <FlashList
        data={tracks}
        extraData={[inPlaylist.size, adding]}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        automaticallyAdjustKeyboardInsets
        keyExtractor={(track) => track.id}
        onEndReached={typed === "" ? songs?.more : undefined}
        onEndReachedThreshold={1}
        ListFooterComponent={
          <View className="px-page pb-row">
            {typed !== "" && results !== undefined && results.tracks.length === 0 ? (
              <Text tone="muted" className="py-4">{`No songs match “${typed}”.`}</Text>
            ) : null}
          </View>
        }
        renderItem={({ item: track }) => {
          const added = inPlaylist.has(track.id);
          const artists = creditText(track);

          return (
            <View className="px-page">
              <Row
                title={track.title}
                subtitle={artists}
                leading={{ kind: "art", url: track.artUrl, recyclingKey: track.id }}
                accessibilityLabel={
                  added ? `${track.title}, ${artists}, added` : `Add ${track.title}, ${artists}`
                }
                onPress={added ? undefined : () => void addTrack(track)}
                trailing={added ? <RowCheck /> : <Icon icon={Plus} tone="muted" size="inline" />}
              />
            </View>
          );
        }}
      />
    </View>
  );
}

export default function AddSongs() {
  const { id } = useLocalSearchParams<{ id: string }>();

  const state = usePlaylist(PlaylistId.make(id));

  if (state.kind === "loading") return <NavBar title="Add songs" />;

  if (state.kind !== "ready") return <ContentUnavailable kind="playlist" state={state} />;

  return <Picker detail={state.detail} />;
}
