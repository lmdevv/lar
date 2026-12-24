import type { Playlist } from "@lar-media/music-core/models";
import { router } from "expo-router";
import { Heart, ListMusic, Plus, Users } from "lucide-react-native";
import { useState } from "react";

import { moreAction, openPlaylistActions, usePageRow } from "@/components/browse/rows";
import { OfflineNotice, OfflineState } from "@/components/states/offline-notice";
import { Button } from "@/components/ui/button";
import { ChipGroup } from "@/components/ui/chip";
import { EmptyState } from "@/components/ui/empty-state";
import { IconButton } from "@/components/ui/icon-button";
import { Row, RowChevron } from "@/components/ui/row";
import { TabRoot } from "@/components/ui/tab-root";
import { countOf } from "@lar-media/music-core/format";
import { playlistLine } from "@lar-media/music-core/playlist-format";
import { useServerReach } from "@/session/server-reach";
import { useMyPlaylists, useSharedPlaylists } from "@/components/playlists/use-playlists";
import { useFirstOf } from "@/lib/details";
import { useMusic } from "@/lib/platform";

/** Which playlists the list shows. */
type Shelf = "yours" | "shared";

const SHELVES = [
  { value: "yours", label: "Yours" },
  { value: "shared", label: "Shared with you" },
] as const;

const LIKES_PAGE = 200;

const openNew = () => router.push("/playlist/new");

function LikedRow() {
  const music = useMusic();
  const page = useFirstOf(music.likes.list, (paginationOpts) => ({ paginationOpts }), LIKES_PAGE);
  const count = page === undefined ? null : page.rows.length;

  return (
    <Row
      title="Liked songs"
      subtitle={
        count === null
          ? " "
          : page?.done === true
            ? countOf(count, "song")
            : `${String(count)}+ songs`
      }
      leading={{ kind: "icon", icon: Heart, tone: "accent" }}
      active
      trailing={<RowChevron />}
      onPress={() => router.push("/liked")}
    />
  );
}

function PlaylistRow({
  playlist,
  sharedByName,
}: {
  readonly playlist: Playlist;
  /** Whether the row is on the Shared shelf, shared with the viewer by name. */
  readonly sharedByName: boolean;
}) {
  const row = usePageRow("playlist", playlist, { kind: "playlist", playlist, sharedByName });

  return (
    <Row
      title={playlist.name}
      subtitle={playlistLine(playlist)}
      leading={{ kind: "art", url: playlist.artUrls[0] ?? null, recyclingKey: playlist.id }}
      trailing={<RowChevron />}
      {...row.press}
      menuAround={row.menuAround}
      accessibilityHint={row.accessibilityHint}
      accessibilityActions={[moreAction(() => openPlaylistActions(playlist))]}
    />
  );
}

function PlaylistRows({
  playlists,
  sharedByName,
}: {
  readonly playlists: ReadonlyArray<Playlist>;
  readonly sharedByName: boolean;
}) {
  return playlists.map((playlist) => (
    <PlaylistRow key={playlist.id} playlist={playlist} sharedByName={sharedByName} />
  ));
}

function Yours() {
  const playlists = useMyPlaylists();

  return (
    <>
      <LikedRow />
      {playlists === undefined ? null : playlists.length === 0 ? (
        <EmptyState
          icon={ListMusic}
          title="Start a playlist."
          body={"Gather songs for a mood,\na trip, or a friend."}
          primary={<Button label="New playlist" icon={Plus} onPress={openNew} />}
        />
      ) : (
        <PlaylistRows playlists={playlists} sharedByName={false} />
      )}
    </>
  );
}

function Shared() {
  const playlists = useSharedPlaylists();

  if (playlists === undefined) return null;

  if (playlists.length === 0) {
    return (
      <EmptyState
        icon={Users}
        title="Nothing shared yet."
        body={"Playlists people share with you\nshow up here."}
      />
    );
  }

  return <PlaylistRows playlists={playlists} sharedByName />;
}

export default function Playlists() {
  const [shelf, setShelf] = useState<Shelf>("yours");

  if (useServerReach() === "offline") {
    return (
      <TabRoot title="Playlists">
        <OfflineState body="Your playlists come back when the server answers." />
      </TabRoot>
    );
  }

  return (
    <TabRoot
      title="Playlists"
      action={<IconButton icon={Plus} label="New playlist" onPress={openNew} />}
    >
      <OfflineNotice variant="card" className="mb-1" />
      <ChipGroup label="Show" options={SHELVES} value={shelf} onChange={setShelf} />
      {shelf === "yours" ? <Yours /> : <Shared />}
    </TabRoot>
  );
}
