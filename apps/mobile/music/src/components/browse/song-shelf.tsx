import type { Track } from "@lar-media/music-core/models";
import { View } from "react-native";

import { SectionHeader } from "@/components/ui/section-header";
import type { SectionAction } from "@/components/ui/section-header";
import { useNowPlaying } from "@/player";

import { usePlayList } from "./play";
import { TrackRow } from "./rows";

/**
 * A titled list of song rows, the first `rows` of `songs`; nothing when there are none. A row's tap
 * plays all of `songs` from that song, including those the shelf leaves out.
 */
export function SongShelf({
  title,
  songs,
  rows = songs.length,
  first = false,
  action,
}: {
  readonly title: string;
  readonly songs: ReadonlyArray<Track>;
  readonly rows?: number;
  readonly first?: boolean;
  readonly action?: SectionAction | undefined;
}) {
  const playingId = useNowPlaying().nowPlaying?.trackId ?? null;
  const { playFrom } = usePlayList();

  if (songs.length === 0) return null;

  const songIds = songs.map((song) => song.id);

  return (
    <View>
      <SectionHeader title={title} first={first} action={action} />
      <View className="bleed-page">
        {songs.slice(0, rows).map((song, index) => (
          <TrackRow
            key={song.id}
            song={song}
            artUrl={song.artUrl}
            active={song.id === playingId}
            onPress={() => playFrom(songIds, index)}
          />
        ))}
      </View>
    </View>
  );
}
