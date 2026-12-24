import { describeFailure } from "@lar-media/mobile-core/failure";
import { useMusicSession } from "@lar-media/player/session-react";
import * as Haptics from "expo-haptics";
import { router, useLocalSearchParams } from "expo-router";
import {
  AudioWaveform,
  Check,
  FastForward,
  Heart,
  Library,
  Link,
  List,
  Plus,
  Users,
} from "lucide-react-native";
import type { LucideIcon } from "lucide-react-native";
import { Fragment, useState } from "react";
import type { ReactNode } from "react";
import { ScrollView, View } from "react-native";

import { ArtistMenu } from "@/components/browse/artist-menu";
import { useSongOps } from "@/components/browse/row-ops";
import type { Departure } from "@/lib/row-ops";
import { DownloadRow } from "@/components/downloads/download-row";
import { SleepTimerRow } from "@/components/playback/sleep-timer";
import { Icon } from "@/components/ui/icon";
import { Row, RowChevron } from "@/components/ui/row";
import { SheetLayout } from "@/components/ui/sheet-layout";
import { Text } from "@/components/ui/text";
import { creditText } from "@lar-media/music-core/credits";
import { isInJam, jamEntryLabel } from "@/lib/jam";
import { songActionKeys } from "@/lib/row-actions";
import type { SongActionKey } from "@/lib/row-actions";
import { parseSongSheet } from "@/lib/song-sheet";
import type { SheetSong, SongSheetOrigin } from "@/lib/song-sheet";

function ActionRow({
  icon,
  label,
  filled = false,
  done = false,
  onPress,
}: {
  readonly icon: LucideIcon;
  readonly label: string;
  readonly filled?: boolean;
  readonly done?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Row
      title={label}
      leading={{ kind: "icon", icon, filled }}
      trailing={done ? <Icon icon={Check} size="inline" /> : undefined}
      onPress={onPress}
    />
  );
}

/** A sheet replaces itself with the next sheet, and closes every sheet before it opens a page. */
const FROM_SHEET: Departure = {
  open: (href) => router.replace(href),
  leave: (open) => {
    router.dismissAll();
    open();
  },
};

const ICONS = {
  playNext: FastForward,
  addToQueue: List,
  addToPlaylist: Plus,
  like: Heart,
  goToAlbum: Library,
  copyLink: Link,
} as const satisfies Partial<Record<SongActionKey, LucideIcon>>;

function Actions({ song, origin }: { readonly song: SheetSong; readonly origin: SongSheetOrigin }) {
  const ops = useSongOps(song, FROM_SHEET);
  const { view } = useMusicSession();
  const inJam = isInJam(view);
  const [failure, setFailure] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const finish = async (action: () => Promise<void>) => {
    setFailure(null);

    try {
      await action();
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      router.back();
    } catch (cause) {
      setFailure(
        cause instanceof Error ? describeFailure(cause) : "Something went wrong. Try again.",
      );
    }
  };

  const copyLink = async () => {
    setFailure(null);

    try {
      await ops.copyLink();
      setCopied(true);
    } catch (cause) {
      setFailure(cause instanceof Error ? describeFailure(cause) : "Couldn’t copy the link.");
    }
  };

  const rows = {
    playNext: (
      <ActionRow
        icon={ICONS.playNext}
        filled
        label="Play next"
        onPress={() => void finish(() => ops.queue(true))}
      />
    ),
    addToQueue: (
      <ActionRow
        icon={ICONS.addToQueue}
        label="Add to queue"
        onPress={() => void finish(() => ops.queue(false))}
      />
    ),
    download: (
      <DownloadRow
        presses={ops.downloads}
        tone="default"
        onDone={() => router.back()}
        onFailure={setFailure}
      />
    ),
    addToPlaylist: (
      <ActionRow icon={ICONS.addToPlaylist} label="Add to playlist" onPress={ops.addToPlaylist} />
    ),
    like: (
      <ActionRow
        icon={ICONS.like}
        filled={ops.liked}
        label={ops.liked ? "Unlike song" : "Like song"}
        onPress={() => void finish(ops.like)}
      />
    ),
    goToAlbum: <ActionRow icon={ICONS.goToAlbum} label="Go to album" onPress={ops.goToAlbum} />,
    goToArtist: (
      <ArtistMenu item={song} label="Go to artist" role="button" onOpen={ops.goToArtist}>
        <Row title="Go to artist" leading={{ kind: "icon", icon: Users }} />
      </ArtistMenu>
    ),
    copyLink: (
      <ActionRow
        icon={ICONS.copyLink}
        label={copied ? "Link copied" : "Copy link"}
        done={copied}
        onPress={() => void copyLink()}
      />
    ),
    audioDetails:
      ops.audio === null ? null : (
        <Row
          title="Audio details"
          subtitle={ops.audio}
          leading={{ kind: "icon", icon: AudioWaveform }}
          trailing={<RowChevron />}
          onPress={ops.audioDetails}
        />
      ),
  } satisfies Record<SongActionKey, ReactNode>;

  return (
    <SheetLayout title={song.title} subtitle={`${creditText(song)} · ${song.album}`}>
      {origin === "player" ? <SleepTimerRow /> : null}
      {songActionKeys(ops.audio !== null).map((key) => (
        <Fragment key={key}>{rows[key]}</Fragment>
      ))}
      {origin === "player" ? (
        <Row
          title={jamEntryLabel(view)}
          active={inJam}
          leading={{ kind: "icon", icon: Users, tone: inJam ? "accent" : "default" }}
          trailing={<RowChevron />}
          onPress={() => {
            FROM_SHEET.leave(() => {
              router.push("/jam");
            });
          }}
        />
      ) : null}
      {failure === null ? null : (
        <View className="pt-3">
          <Text variant="calloutMedium" tone="danger" accessibilityLiveRegion="polite">
            {failure}
          </Text>
        </View>
      )}
    </SheetLayout>
  );
}

export default function SongActions() {
  const sheet = parseSongSheet(useLocalSearchParams());

  if (sheet === null) {
    return (
      <SheetLayout title="Song" subtitle="This song couldn’t be opened. Close and try again." />
    );
  }

  return (
    <ScrollView>
      <Actions song={sheet.song} origin={sheet.origin} />
    </ScrollView>
  );
}
