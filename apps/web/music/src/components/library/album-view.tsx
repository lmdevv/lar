import { formatTotal, plural } from "@/lib/format";
import type { AlbumFacts, TrackFacts, TrackId } from "@/lib/models";
import type { ReactNode } from "react";

import { ArtistCredits } from "./artist-credits";
import { Artwork } from "./artwork";
import { CollectionHeader } from "./collection-header";
import type { CollectionControls } from "./collection-header";
import { TrackList } from "./track-list";
import type { RowActions } from "./track-list";

/**
 * An album's page, its header above its songs, drawn from the album's public facts so that a
 * household member and a guest see the same page. What differs comes in as props: the header's
 * controls, the rows' actions, and whether artist names link to their pages. Its counts and
 * length are the listed songs', so a song link's page counts its one song.
 */
export function AlbumView<T extends TrackFacts>({
  detail,
  tracks,
  controls,
  rowActions,
  artistLinks,
  highlight,
  children,
}: {
  readonly detail: AlbumFacts;
  /** The songs it lists and plays: the album's, or a song link's one song. */
  readonly tracks: ReadonlyArray<T>;
  readonly controls?: CollectionControls | undefined;
  readonly rowActions?: RowActions<T> | undefined;
  /** Whether artist names link to their pages, which only the household can open. */
  readonly artistLinks: boolean;
  /** A song to highlight and scroll to, from a shared song link. */
  readonly highlight?: TrackId | null | undefined;
  /** What follows the songs. */
  readonly children?: ReactNode;
}) {
  const { album } = detail;
  const year = album.year === null ? null : String(album.year);
  const durationMs = tracks.reduce((total, track) => total + track.durationMs, 0);

  const eyebrow = ["Album", year, plural(tracks.length, "song"), formatTotal(durationMs)]
    .filter((part) => part !== null)
    .join(" · ");

  return (
    <div className="flex flex-col gap-8 px-6 pt-6 pb-12 md:px-10 md:pt-row lg:px-12">
      <CollectionHeader
        cover={
          <Artwork
            url={album.artUrl}
            seed={album.id}
            className="size-40 rounded-md shadow-cover sm:size-44 md:size-52 lg:size-58"
          />
        }
        eyebrow={eyebrow}
        title={album.title}
        subtitle={<ArtistCredits item={album} links={artistLinks} />}
        tracks={tracks}
        {...controls}
      />
      <TrackList
        tracks={tracks}
        variant="album"
        label={`Songs on ${album.title}`}
        album={album}
        rowActions={rowActions}
        artistLinks={artistLinks}
        highlight={highlight ?? null}
      />
      {children}
    </div>
  );
}
