import { Clock } from "lucide-react-native";
import { View } from "react-native";

import { ListPage } from "@/components/browse/list-page";
import { usePlayList } from "@/components/browse/play";
import { TrackRow } from "@/components/browse/rows";
import { EmptyState } from "@/components/ui/empty-state";
import { SectionHeader } from "@/components/ui/section-header";
import { useHistory } from "@/lib/details";
import { historyRows } from "@lar-media/music-core/history";
import { useToday } from "@/lib/use-today";
import { useNowPlaying } from "@/player";

const HISTORY_LIMIT = 200;

export default function History() {
  const history = useHistory(HISTORY_LIMIT);
  const playingId = useNowPlaying().nowPlaying?.trackId ?? null;
  const { playFrom } = usePlayList();
  const today = useToday();

  const plays = history ?? [];
  const rows = historyRows(plays, today);
  const trackIds = plays.map((play) => play.track.id);

  return (
    <ListPage
      bar={{ title: "History" }}
      data={rows}
      extraData={playingId}
      keyExtractor={(row) => row.key}
      getItemType={(row) => row.kind}
      footer={
        history !== undefined && history.length === 0 ? (
          <View className="px-page">
            <EmptyState
              icon={Clock}
              title={"Nothing played\nyet."}
              body={"Songs you play show up here,\nnewest first."}
            />
          </View>
        ) : null
      }
      renderItem={({ item }) =>
        item.kind === "day" ? (
          <View className="px-page">
            <SectionHeader title={item.label} />
          </View>
        ) : (
          <TrackRow
            song={item.play.track}
            artUrl={item.play.track.artUrl}
            active={item.play.track.id === playingId}
            onPress={() => playFrom(trackIds, item.index)}
          />
        )
      }
    />
  );
}
