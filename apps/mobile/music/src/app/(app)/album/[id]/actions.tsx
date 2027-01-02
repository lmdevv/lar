import { AlbumId } from "@lar-media/music-core/ids";
import type { AlbumDetail } from "@lar-media/music-core/models";
import { describeFailure } from "@lar-media/mobile-core/failure";
import { useAlbumDetail } from "@/lib/details";
import { Option, Schema } from "effect";
import { router, useLocalSearchParams } from "expo-router";
import { FastForward, List, Share, Speaker, Users } from "lucide-react-native";
import type { LucideIcon } from "lucide-react-native";
import { Fragment, useState } from "react";
import type { ReactNode } from "react";

import { ArtistMenu } from "@/components/browse/artist-menu";
import { useAlbumOps } from "@/components/browse/row-ops";
import type { Departure } from "@/lib/row-ops";
import { DownloadRow } from "@/components/downloads/download-row";
import { useCloseAfter } from "@/components/playlists/use-close-after";
import { Row, RowCheck, RowChevron } from "@/components/ui/row";
import { SheetLayout } from "@/components/ui/sheet-layout";
import { Text } from "@/components/ui/text";
import { creditText } from "@lar-media/music-core/credits";
import { countOf } from "@lar-media/music-core/format";
import { ALBUM_ACTION_KEYS, albumActionReady } from "@/lib/row-actions";
import type { AlbumActionKey } from "@/lib/row-actions";

const decodeId = Schema.decodeUnknownOption(AlbumId);

const CONFIRM_MS = 700;

type QuietKey = "next" | "later" | "copy";

const QUIET_ACTIONS = {
  next: { label: "Play next", done: "Playing next", icon: FastForward, filled: true },
  later: { label: "Add to queue", done: "Added to queue", icon: List, filled: false },
  copy: { label: "Copy link", done: "Link copied", icon: Share, filled: false },
} as const satisfies Record<
  QuietKey,
  {
    readonly label: string;
    readonly done: string;
    readonly icon: LucideIcon;
    readonly filled: boolean;
  }
>;

const subtitleOf = ({ album, tracks }: AlbumDetail): string =>
  [
    creditText(album),
    album.year === null ? null : String(album.year),
    countOf(tracks.length, "song"),
  ]
    .filter((part) => part !== null)
    .join(" · ");

/** A sheet replaces itself with Play on, and closes before it opens a page. */
const FROM_SHEET: Departure = {
  open: (href) => router.replace(href),
  leave: (open) => {
    router.back();
    open();
  },
};

function Sheet({ detail }: { readonly detail: AlbumDetail }) {
  const { album } = detail;
  const trackIds = detail.tracks.map((track) => track.id);
  const ops = useAlbumOps(album.id, { facts: album, trackIds }, FROM_SHEET);
  const closeSoon = useCloseAfter(CONFIRM_MS);
  const [confirmed, setConfirmed] = useState<QuietKey | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const run = async (key: QuietKey) => {
    setFailure(null);

    try {
      if (key === "copy") await ops.copyLink();
      else await ops.queue(trackIds, key === "next");

      setConfirmed(key);
      closeSoon();
    } catch (cause) {
      setFailure(
        cause instanceof Error ? describeFailure(cause) : "Something went wrong. Try again.",
      );
    }
  };

  const ready = (key: AlbumActionKey) =>
    albumActionReady(key, { songs: trackIds.length, canPlayOn: ops.canPlayOn });

  const quiet = (key: QuietKey, enabled: boolean) => {
    const action = QUIET_ACTIONS[key];
    const done = confirmed === key;

    return (
      <Row
        key={key}
        title={done ? action.done : action.label}
        leading={{ kind: "icon", icon: action.icon, filled: action.filled }}
        trailing={done ? <RowCheck /> : undefined}
        dimmed={!enabled}
        onPress={confirmed === null && enabled ? () => void run(key) : undefined}
      />
    );
  };

  const rows = {
    download: (
      <DownloadRow
        presses={ops.downloads}
        tone="default"
        onDone={() => router.back()}
        onFailure={setFailure}
      />
    ),
    playNext: quiet("next", ready("playNext")),
    addToQueue: quiet("later", ready("addToQueue")),
    playOn: (
      <Row
        title="Play on"
        leading={{ kind: "icon", icon: Speaker }}
        trailing={<RowChevron />}
        dimmed={!ready("playOn")}
        onPress={ready("playOn") ? ops.playOn : undefined}
      />
    ),
    goToArtist: (
      <ArtistMenu item={album} label="Go to artist" role="button" onOpen={ops.goToArtist}>
        <Row title="Go to artist" leading={{ kind: "icon", icon: Users }} />
      </ArtistMenu>
    ),
    copyLink: quiet("copy", true),
  } satisfies Record<AlbumActionKey, ReactNode>;

  return (
    <SheetLayout title={album.title} subtitle={subtitleOf(detail)}>
      {ALBUM_ACTION_KEYS.map((key) => (
        <Fragment key={key}>{rows[key]}</Fragment>
      ))}
      {failure === null ? null : (
        <Text variant="calloutMedium" tone="danger" className="pt-3">
          {failure}
        </Text>
      )}
    </SheetLayout>
  );
}

export default function AlbumActions() {
  const albumId = Option.getOrNull(decodeId(useLocalSearchParams().id));
  const detail = useAlbumDetail(albumId ?? "skip");

  if (albumId === null || detail instanceof Error) {
    return (
      <SheetLayout title="Album" subtitle="This album couldn’t be opened. Close and try again." />
    );
  }

  return detail === undefined ? null : <Sheet detail={detail} />;
}
