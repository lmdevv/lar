import { PlaylistId } from "@lar-media/music-core/ids";
import { can } from "@/lib/capabilities";
import { describeFailure } from "@lar-media/mobile-core/failure";
import { router, useLocalSearchParams } from "expo-router";
import { FastForward, List, ListMusic, LogOut, Share, Trash2, Users } from "lucide-react-native";
import type { LucideIcon } from "lucide-react-native";
import { useState } from "react";

import { usePlaylistOps } from "@/components/browse/row-ops";
import { playableTrackIds } from "@/lib/row-ops";
import type { Departure } from "@/lib/row-ops";
import { DownloadRow } from "@/components/downloads/download-row";
import { SheetUnavailable } from "@/components/playlists/unavailable";
import { usePlaylist } from "@/components/playlists/use-playlist";
import { useCloseAfter } from "@/components/playlists/use-close-after";
import { Row, RowCheck } from "@/components/ui/row";
import { SheetLayout } from "@/components/ui/sheet-layout";
import { Text } from "@/components/ui/text";
import { ownershipLine } from "@lar-media/music-core/playlist-format";
import { playlistActionKeys, playlistActionLabel, playlistActionReady } from "@/lib/row-actions";
import type { PlaylistActionKey, PlaylistContext } from "@/lib/row-actions";
import { useMaybeMe } from "@/session/me";
import { useSharedPlaylists } from "@/components/playlists/use-playlists";

/** How the sheet draws each action but Download, whose rows draw themselves. */
const LOOKS = {
  next: { icon: FastForward, filled: true, done: "Playing next" },
  later: { icon: List, filled: false, done: "Added to queue" },
  edit: { icon: ListMusic, filled: false, done: null },
  sharing: { icon: Users, filled: false, done: null },
  copy: { icon: Share, filled: false, done: "Link copied" },
  delete: { icon: Trash2, filled: false, done: null },
  leave: { icon: LogOut, filled: false, done: null },
} as const satisfies Record<
  Exclude<PlaylistActionKey, "download">,
  { readonly icon: LucideIcon; readonly filled: boolean; readonly done: string | null }
>;

/** A sheet replaces itself with the next sheet, and closes before it opens a page. */
const FROM_SHEET: Departure = {
  open: (href) => router.replace(href),
  leave: (open) => {
    router.back();
    open();
  },
};

const CONFIRM_MS = 700;

function Sheet({ context }: { readonly context: PlaylistContext }) {
  const { playlist } = context;
  const ops = usePlaylistOps(playlist.id, FROM_SHEET);
  const [confirmedKey, setConfirmedKey] = useState<PlaylistActionKey | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const closeSoon = useCloseAfter(CONFIRM_MS);

  const confirm = (key: PlaylistActionKey) => {
    setConfirmedKey(key);
    closeSoon();
  };

  const run = async (key: Exclude<PlaylistActionKey, "download">) => {
    setFailure(null);

    if (key === "next" || key === "later") {
      if (context.trackIds === null) return;

      await ops.queue(context.trackIds, key === "next");
      confirm(key);

      return;
    }

    if (key === "copy") {
      try {
        await ops.copyLink();
        confirm(key);
      } catch (cause) {
        setFailure(cause instanceof Error ? describeFailure(cause) : "Couldn’t copy the link.");
      }

      return;
    }

    ops.open(key);
  };

  return (
    <SheetLayout title={playlist.name} subtitle={ownershipLine(playlist, "actions")}>
      {playlistActionKeys(context).map((key) => {
        if (key === "download") {
          return (
            <DownloadRow
              key={key}
              presses={ops.downloads}
              tone="muted"
              onDone={() => router.back()}
              onFailure={setFailure}
            />
          );
        }

        const look = LOOKS[key];
        const label = playlistActionLabel(key, context);
        const ready = playlistActionReady(key, context);

        return (
          <Row
            key={key}
            title={confirmedKey === key ? (look.done ?? label) : label}
            leading={{ kind: "icon", icon: look.icon, tone: "muted", filled: look.filled }}
            trailing={confirmedKey === key ? <RowCheck /> : undefined}
            dimmed={!ready}
            onPress={confirmedKey === null && ready ? () => void run(key) : undefined}
          />
        );
      })}
      {failure === null ? null : (
        <Text variant="calloutMedium" tone="danger" className="pt-3">
          {failure}
        </Text>
      )}
    </SheetLayout>
  );
}

export default function PlaylistActions() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const playlistId = PlaylistId.make(id);
  const state = usePlaylist(playlistId);
  const shared = useSharedPlaylists();
  const me = useMaybeMe();

  if (state.kind === "unavailable" || state.kind === "failed") {
    return <SheetUnavailable state={state} />;
  }

  if (state.kind === "loading" || shared === undefined || me === null) return null;
  const { detail } = state;

  const context: PlaylistContext = {
    playlist: detail.playlist,
    trackIds: playableTrackIds(detail.items),
    canShare: can(me, "share"),
    sharedByName: shared.some((playlist) => playlist.id === playlistId),
  };

  return <Sheet context={context} />;
}
