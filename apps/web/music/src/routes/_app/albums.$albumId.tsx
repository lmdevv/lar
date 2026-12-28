import type { PageOpts } from "@lar-media/ui/lib/pages";
import { createFileRoute } from "@tanstack/react-router";
import type { ErrorComponentProps } from "@tanstack/react-router";
import { Schema } from "effect";

import { DetailError } from "@/components/route-error";
import type { MissingCopy } from "@/components/route-error";

import { GuestLinkMenuItem } from "@/components/guests/guest-links";
import { AlbumView } from "@/components/library/album-view";
import {
  CollectionHeaderSkeleton,
  householdControls,
} from "@/components/library/collection-header";
import { MixShelf } from "@/components/library/shelves";
import { PlayOnMenu } from "@/components/player/play-on-menu";
import { AlbumMixMenu } from "@/components/playlists/album-mixes";
import { TrackListSkeleton, householdRows } from "@/components/library/track-list";
import { asAlbumId, asTrackId } from "@/lib/models";
import type { AlbumId } from "@/lib/models";
import { preloadAllRows, useAllRows } from "@/lib/pages";
import { useMusic, useRead } from "@/lib/platform";

const MISSING: MissingCopy = {
  title: "This album isn't in your library anymore",
  description:
    "A rescan may have removed it, its folder was removed from Lar Music, it's in a library that isn't shared with you, or the link is wrong.",
  back: { to: "/albums", label: "Back to albums" },
};

const AlbumSearch = Schema.Struct({ track: Schema.optionalKey(Schema.String) });

const tracksOf = (albumId: AlbumId) => (paginationOpts: PageOpts) => ({ albumId, paginationOpts });

export const Route = createFileRoute("/_app/albums/$albumId")({
  params: {
    parse: (params) => ({ albumId: asAlbumId(params.albumId) }),
    stringify: (params) => ({ albumId: params.albumId }),
  },
  validateSearch: Schema.toStandardSchemaV1(AlbumSearch),
  loader: async ({ context: { platform }, params: { albumId } }) => {
    await Promise.all([
      platform.music.albums.get.preload({ albumId }),
      preloadAllRows(platform.music.albums.tracks, tracksOf(albumId)),
    ]);
  },
  pendingComponent: AlbumSkeleton,
  component: AlbumPage,
  errorComponent: AlbumError,
});

function AlbumSkeleton() {
  return (
    <div className="flex flex-col gap-8 px-6 pt-6 pb-12 md:px-10 md:pt-row lg:px-12">
      <CollectionHeaderSkeleton />
      <TrackListSkeleton variant="album" header />
    </div>
  );
}

function AlbumPage() {
  const { albumId } = Route.useParams();
  const { track: highlight } = Route.useSearch();
  const music = useMusic();
  const detail = useRead(music.albums.get, { albumId });
  const tracks = useAllRows(music.albums.tracks, tracksOf(albumId));

  if (detail === undefined || tracks === undefined) return <AlbumSkeleton />;

  const { album, mixes = [] } = detail;

  return (
    <AlbumView
      detail={detail}
      tracks={tracks}
      artistLinks
      rowActions={householdRows}
      highlight={highlight === undefined ? null : asTrackId(highlight)}
      controls={householdControls({
        tracks,
        label: album.title,
        link: { kind: "album", id: album.id },
        extra: (
          <>
            <GuestLinkMenuItem
              name={album.title}
              target={{
                kind: "item",
                item: { domain: "music", ref: { type: "album", id: album.id } },
              }}
            />
            <PlayOnMenu item={{ domain: "music", ref: { type: "album", id: album.id } }} />
            <AlbumMixMenu mixes={mixes} />
          </>
        ),
      })}
    >
      {mixes.length === 0 ? null : <MixShelf title="Mixes" mixes={mixes} />}
    </AlbumView>
  );
}

function AlbumError(props: ErrorComponentProps) {
  return <DetailError {...props} copy={MISSING} />;
}
