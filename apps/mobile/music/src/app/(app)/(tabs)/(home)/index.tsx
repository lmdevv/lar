import type { OfflineAlbum } from "@/downloads/sync";
import { homeShelves } from "@lar-media/player/home-shelves";
import type { HomeShelf, MusicHome } from "@lar-media/player/home-shelves";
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
import { homeStats } from "@lar-media/music-core/format";
import { distinctSongs } from "@lar-media/music-core/history";
import { cardOf } from "@/lib/offline-library";
import { DEVICE_FAMILY } from "@/lib/this-device";
import { useMusic, useReadAnswer } from "@/lib/platform";
import { useServerReach } from "@/session/server-reach";

/** How many songs a song shelf shows; its rows still play the whole list. */
const SHELF_SONGS = 5;

/** Each shelf's heading; the web Home names them the same. */
const TITLES: Readonly<Record<HomeShelf["kind"], string>> = {
  rotation: "Back in rotation",
  onRepeat: "On repeat",
  topArtists: "Top artists",
  mixes: "Made for you",
  added: "Recently added",
  forgotten: "Forgotten favorites",
  neverPlayed: "Never played",
};

const ALL_ALBUMS: SectionAction = { kind: "chevron", onPress: () => router.push("/albums") };

function Shelf({ shelf, first }: { readonly shelf: HomeShelf; readonly first: boolean }) {
  const title = TITLES[shelf.kind];

  if (shelf.kind === "rotation" || shelf.kind === "added") {
    return <AlbumRail first={first} title={title} albums={shelf.albums} action={ALL_ALBUMS} />;
  }

  if (shelf.kind === "neverPlayed") {
    return <AlbumRail first={first} title={title} albums={shelf.albums} />;
  }

  if (shelf.kind === "onRepeat" || shelf.kind === "forgotten") {
    return <SongShelf first={first} title={title} songs={shelf.songs} rows={SHELF_SONGS} />;
  }

  if (shelf.kind === "topArtists") {
    return <ArtistRail first={first} title={title} artists={shelf.artists} />;
  }

  return <MixRail first={first} title={title} mixes={shelf.mixes} />;
}

/**
 * Home's shelves, from Home's own answer and, once they answer, the shelves built from what the
 * person plays, which Home never waits for.
 */
function Shelves({ home }: { readonly home: MusicHome }) {
  const shelves = homeShelves(home, usePersonal());

  return shelves.map((shelf, index) => (
    <Shelf key={shelf.kind} shelf={shelf} first={index === 0} />
  ));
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
