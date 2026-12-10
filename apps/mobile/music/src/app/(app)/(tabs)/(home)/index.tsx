import type { OfflineAlbum } from "@/downloads/sync";
import { router } from "expo-router";

import { AlbumRail } from "@/components/browse/album-rail";
import { ArtistRail } from "@/components/browse/artist-rail";
import { MixRail } from "@/components/browse/mix-rail";
import { SongShelf } from "@/components/browse/song-shelf";
import { EmptyHome, HomeSkeleton, MoreOnTheWay, ScanNotice } from "@/components/states/home-states";
import { OfflineNotice } from "@/components/states/offline-notice";
import type { SectionAction } from "@/components/ui/section-header";
import { TabRoot } from "@/components/ui/tab-root";
import { useDownloadsLibrary } from "@/downloads";
import { HomeLaunchMarks } from "@/lib/app-events";
import { LIBRARY_HOME, RECENT_PLAYS, useHistory, usePersonal } from "@/lib/details";
import { homeStats } from "@/lib/format";
import { distinctSongs } from "@/lib/history";
import { homeShelves } from "@/lib/home-shelves";
import type { HomeShelf } from "@/lib/home-shelves";
import type { Home as HomeAnswer } from "@/lib/models";
import { cardOf } from "@/lib/offline-library";
import { DEVICE_FAMILY } from "@/lib/this-device";
import { useMusic, useReadAnswer } from "@/lib/platform";
import { useServerReach } from "@/session/server-reach";

/** How many songs a song shelf shows; its rows still play the whole list. */
const SHELF_SONGS = 5;

const ALBUM_ACTIONS: Readonly<
  Record<"rotation" | "added" | "neverPlayed", SectionAction | undefined>
> = {
  rotation: { kind: "chevron", onPress: () => router.push("/albums") },
  added: { kind: "link", label: "See all", onPress: () => router.push("/albums") },
  neverPlayed: undefined,
};

function Shelf({ shelf, first }: { readonly shelf: HomeShelf; readonly first: boolean }) {
  if (shelf.kind === "albums") {
    return (
      <AlbumRail
        first={first}
        title={shelf.title}
        albums={shelf.albums}
        action={ALBUM_ACTIONS[shelf.key]}
      />
    );
  }

  if (shelf.kind === "songs") {
    return <SongShelf first={first} title={shelf.title} songs={shelf.songs} rows={SHELF_SONGS} />;
  }

  if (shelf.kind === "artists") {
    return <ArtistRail first={first} title={shelf.title} artists={shelf.artists} />;
  }

  return <MixRail first={first} title={shelf.title} mixes={shelf.mixes} />;
}

/**
 * Home's shelves, from Home's own answer and, once they answer, the shelves built from what the
 * person plays, which Home never waits for.
 */
function Shelves({ home }: { readonly home: HomeAnswer }) {
  const shelves = homeShelves(home, usePersonal());

  return shelves.map((shelf, index) => <Shelf key={shelf.key} shelf={shelf} first={index === 0} />);
}

function RecentlyPlayed() {
  const plays = useHistory(RECENT_PLAYS);

  return (
    <SongShelf
      title="Recently played"
      songs={distinctSongs(plays ?? [], SHELF_SONGS)}
      action={{ kind: "chevron", onPress: () => router.push("/history") }}
    />
  );
}

function OnThisPhone({ albums }: { readonly albums: ReadonlyArray<OfflineAlbum> }) {
  return (
    <AlbumRail
      title={`On this ${DEVICE_FAMILY}`}
      albums={albums.map(cardOf)}
      action={{ kind: "chevron", onPress: () => router.push("/downloaded") }}
    />
  );
}

export default function Home() {
  const { data: home, saved } = useReadAnswer(useMusic().library.home, LIBRARY_HOME);
  const reach = useServerReach();
  const { albums } = useDownloadsLibrary();
  const onPhone = reach === "offline" || (reach === "reconnecting" && albums.length > 0);

  return (
    <TabRoot
      title="Home"
      figures={home === undefined || onPhone ? undefined : homeStats(home.stats)}
    >
      <OfflineNotice variant="card" className={onPhone ? "" : "mb-1"} />
      {onPhone ? (
        <OnThisPhone albums={albums} />
      ) : home === undefined ? (
        <HomeSkeleton />
      ) : home.stats.tracks === 0 ? (
        <EmptyHome />
      ) : (
        <>
          <ScanNotice tracks={home.stats.tracks} />
          <Shelves home={home} />
          <MoreOnTheWay />
          <RecentlyPlayed />
        </>
      )}
      <HomeLaunchMarks
        content={onPhone ? "downloads" : home === undefined ? null : saved ? "saved" : "network"}
      />
    </TabRoot>
  );
}
