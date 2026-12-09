import { Badge } from "@/components/ui/badge";

import { formatTotal, plural } from "@/lib/format";
import type { AlbumFacts, TrackFacts, TrackId } from "@/lib/models";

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
}: {
  readonly detail: AlbumFacts;
  /** The songs it lists and plays: the album's, or a song link's one song. */
  readonly tracks: ReadonlyArray<T>;
  readonly controls: CollectionControls;
  readonly rowActions?: RowActions<T> | undefined;
  /** Whether artist names link to their pages, which only the household can open. */
  readonly artistLinks: boolean;
  /** A song to highlight and scroll to, from a shared song link. */
  readonly highlight?: TrackId | null | undefined;
}) {
  const { album } = detail;
  const year = album.year === null ? null : String(album.year);
  const lossless = tracks.length > 0 && tracks.every((track) => track.lossless);
  const durationMs = tracks.reduce((total, track) => total + track.durationMs, 0);

  const eyebrow = ["Album", year, plural(tracks.length, "song"), formatTotal(durationMs)]
    .filter((part) => part !== null)
    .join(" · ");

  const phoneMeta = [detail.genre, year, lossless ? "Lossless" : detail.format]
    .filter((part) => part !== null)
    .join(" · ");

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
        eyebrow={eyebrow}
        title={album.title}
        subtitle={<ArtistCredits item={album} links={artistLinks} />}
        phoneMeta={phoneMeta}
        badge={<Badge tone="outline">{detail.format}</Badge>}
        tracks={tracks}
        {...controls}
      />
      <div className="-mx-5 pl-5 lg:mx-0 lg:pl-0">
        <TrackList
          tracks={tracks}
          variant="album"
          label={`Songs on ${album.title}`}
          album={album}
          rowActions={rowActions}
          artistLinks={artistLinks}
          highlight={highlight ?? null}
        />
      </div>
    </div>
  );
}
