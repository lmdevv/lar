import { Badge } from "@/components/ui/badge";
import type { PageOpts } from "@lar-media/ui/lib/pages";
import { createFileRoute } from "@tanstack/react-router";
import type { ErrorComponentProps } from "@tanstack/react-router";
import { Schema } from "effect";

import { DetailError } from "@/components/route-error";
import type { MissingCopy } from "@/components/route-error";

import { GuestLinkMenuItem } from "@/components/guests/guest-links";
import { ArtistCredits } from "@/components/library/artist-credits";
import { Artwork } from "@/components/library/artwork";
import { CollectionHeader, CollectionHeaderSkeleton } from "@/components/library/collection-header";
import { PlayOnMenu } from "@/components/player/play-on-menu";
import { TrackList, TrackListSkeleton } from "@/components/library/track-list";
import { formatTotal, plural } from "@/lib/format";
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
    <div className="flex flex-col gap-8 px-5 pt-safe-top-sm lg:px-12 lg:pt-row">
      <CollectionHeaderSkeleton />
      <div className="-mx-5 pl-5 lg:mx-0 lg:pl-0">
        <TrackListSkeleton variant="album" header />
      </div>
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

  const { album } = detail;
  const lossless = tracks.length > 0 && tracks.every((track) => track.lossless);

  const meta = [
    "Album",
    album.year === null ? null : String(album.year),
    plural(album.trackCount, "song"),
    formatTotal(detail.durationMs),
  ]
    .filter((part) => part !== null)
    .join(" · ");

  const artistLink = <ArtistCredits item={album} />;

  return (
    <div className="flex flex-col gap-8 px-5 pt-safe-top-sm lg:px-12 lg:pt-row">
      <CollectionHeader
        cover={
          <Artwork url={album.artUrl} seed={album.id} className="size-58 rounded-md shadow-cover" />
        }
        phoneCover={
          <Artwork
            url={album.artUrl}
            seed={album.id}
            className="size-67.5 rounded-lg shadow-cover-phone"
          />
        }
        eyebrow={meta}
        title={album.title}
        subtitle={artistLink}
        phoneMeta={[
          detail.genre,
          album.year === null ? null : String(album.year),
          lossless ? "Lossless" : detail.format,
        ]
          .filter((part) => part !== null)
          .join(" · ")}
        badge={<Badge tone="outline">{detail.format}</Badge>}
        tracks={tracks}
        link={{ kind: "album", id: album.id }}
        menuExtra={
          <>
            <GuestLinkMenuItem
              name={album.title}
              target={{
                kind: "item",
                item: { domain: "music", ref: { type: "album", id: album.id } },
              }}
            />
            <PlayOnMenu item={{ domain: "music", ref: { type: "album", id: album.id } }} />
          </>
        }
      />
      <div className="-mx-5 pl-5 lg:mx-0 lg:pl-0">
        <TrackList
          tracks={tracks}
          variant="album"
          label={`Songs on ${album.title}`}
          album={album}
          highlight={highlight === undefined ? null : asTrackId(highlight)}
        />
      </div>
    </div>
  );
}

function AlbumError(props: ErrorComponentProps) {
  return <DetailError {...props} copy={MISSING} />;
}
