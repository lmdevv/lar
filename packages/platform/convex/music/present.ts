import { TICKET_PARAM, artworkTicketId } from "@lar-media/contracts/ticket";

import type { Handlers as AlbumHandlers } from "../../commands/music/albums";
import type { Handlers as ArtistHandlers } from "../../commands/music/artists";
import type { Handlers as PlaybackHandlers } from "../../commands/music/playback";
import type { Handlers as PlaylistHandlers } from "../../commands/music/playlists";
import type { Handlers as TrackHandlers } from "../../commands/music/tracks";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import type { Reach } from "../core/permissions/grants";
import { issueShareableTicket } from "../core/tickets";
import { plus } from "../movies/reads";
import type { Reads } from "../movies/reads";
import { visibleCounts } from "./explicitTotals";
import { getsOf, rowsOf } from "./reads";
import type { ArtistCredit } from "./validators";

type Result<H> = H extends (...args: never) => infer Answer ? Awaited<Answer> : never;

/** A song as the music commands answer it. */
export type Track = Result<TrackHandlers["list"]>["page"][number];

/** A song's public facts, which a guest who may play it sees too. */
export type TrackFacts = Result<PlaybackHandlers["tracks"]>["page"][number];

/** An album's public facts, which a guest who may play it sees too. */
export type AlbumFacts = Omit<Result<AlbumHandlers["get"]>, "mixes">;

/** An album in a row or a list. */
export type AlbumCard = Result<AlbumHandlers["list"]>["page"][number];

/** An artist in a row or a list. */
export type ArtistCard = Result<ArtistHandlers["list"]>["page"][number];

/** A playlist's summary. */
export type Playlist = Result<PlaylistHandlers["get"]>;

/** Someone named on shared things. */
export type Contributor = NonNullable<Playlist["owner"]>;

/**
 * The path of a music artwork on the media server with its shareable `image` ticket (ADR 0011):
 * `/music/art/<hash>?ticket=<ticket>`. The ticket names `artworkTicketId(hash)`, the same string
 * for a week, so a query may issue it and image caches keep working.
 */
const artPath = async (hash: string): Promise<string> => {
  const { ticket } = await issueShareableTicket({
    kind: "artwork",
    id: await artworkTicketId(hash),
  });

  return `/music/art/${encodeURIComponent(hash)}?${TICKET_PARAM}=${ticket}`;
};

/** Presents catalog rows for one call, signing each artwork it names once. */
export interface MusicPresenter {
  readonly art: (hash: string | null) => Promise<string | null>;
  /** A song's public facts, for a household read and a guest's alike. */
  readonly trackFacts: (track: Doc<"tracks">) => Promise<TrackFacts>;
  /** A song's facts with whether the caller likes it. */
  readonly track: (track: Doc<"tracks">, liked: boolean) => Promise<Track>;
}

/** Album and artist counts reflect the songs visible to this listener. */
export interface CatalogPresenter extends MusicPresenter {
  readonly album: (album: Doc<"albums">) => Promise<AlbumCard>;
  /** An album's public facts, for a household read and a guest's alike. */
  readonly albumFacts: (album: Doc<"albums">) => Promise<AlbumFacts>;
  /** An artist with the artwork to show for them: their own, or their newest album's. */
  readonly artist: (artist: Doc<"artists">, artHash: string | null) => Promise<ArtistCard>;
}

/**
 * Whom a song or an album credits, in order; a row a release before credits wrote credits its one
 * artist under the name it shows.
 */
export const creditsOf = (row: {
  readonly artistId: Id<"artists">;
  readonly artistName: string;
  readonly credits?: ReadonlyArray<ArtistCredit>;
}): Array<ArtistCredit> =>
  row.credits?.map(({ artistId, name }) => ({ artistId, name })) ?? [
    { artistId: row.artistId, name: row.artistName },
  ];

/** A presenter for one call. */
export const musicPresenter = (): MusicPresenter => {
  const paths = new Map<string, Promise<string>>();

  const art = async (hash: string | null): Promise<string | null> => {
    if (hash === null) return null;

    const known = paths.get(hash);

    if (known !== undefined) return known;

    const path = artPath(hash);

    paths.set(hash, path);

    return path;
  };

  const trackFacts = async (track: Doc<"tracks">): Promise<TrackFacts> => ({
    id: track._id,
    title: track.title,
    artist: track.artistName,
    artistId: track.artistId,
    credits: creditsOf(track),
    album: track.albumTitle,
    albumId: track.albumId,
    trackNumber: track.trackNumber,
    discNumber: track.discNumber,
    durationMs: track.durationMs,
    codec: track.codec,
    lossless: track.lossless,
    bitrate: track.bitrate,
    sampleRate: track.sampleRate,
    bitDepth: track.bitDepth,
    artUrl: await art(track.artHash),
  });

  return {
    art,
    trackFacts,
    track: async (track, liked) => ({ ...(await trackFacts(track)), liked }),
  };
};

/** Shares artwork tickets and pending explicit counts across the cards in a call. */
export const catalogPresenter = (db: DatabaseReader, reach: Reach): CatalogPresenter => {
  const present = musicPresenter();
  const counts = visibleCounts(db, reach);

  const album = async (row: Doc<"albums">, trackCount: number): Promise<AlbumCard> => ({
    id: row._id,
    title: row.title,
    artist: row.artistName,
    artistId: row.artistId,
    credits: creditsOf(row),
    year: row.year,
    artUrl: await present.art(row.artHash),
    trackCount,
  });

  return {
    ...present,
    album: async (row) => album(row, (await counts.album(row, "card")).tracks),
    albumFacts: async (row) => {
      const totals = await counts.album(row, "detail");

      return {
        album: await album(row, totals.tracks),
        durationMs: totals.durationMs,
        genre: row.genre,
        format: row.format,
      };
    },
    artist: async (artist, artHash) => {
      const [trackCount, artUrl, portraitUrl, coverUrl] = await Promise.all([
        counts.artist(artist),
        present.art(artHash),
        present.art(artist.portraitHash ?? null),
        present.art(artist.coverHash ?? null),
      ]);

      const card = {
        id: artist._id,
        name: artist.name,
        albumCount: artist.albumCount,
        artUrl,
        portraitUrl,
        coverUrl,
        portraitSource: artist.portraitSource ?? null,
        coverSource: artist.coverSource ?? null,
      };

      return trackCount === undefined ? card : { ...card, trackCount };
    },
  };
};

/** Albums one artist's artwork fallback reads at most: their newest. */
export const ARTIST_ART_ALBUMS = 4;

/** What an artist's artwork fallback reads: their newest album links, those albums, and older rows. */
export const ARTIST_ART_READS: Reads = plus(
  plus(rowsOf("albumArtists", ARTIST_ART_ALBUMS), getsOf("albums", ARTIST_ART_ALBUMS)),
  rowsOf("albums", ARTIST_ART_ALBUMS),
);

/**
 * The artwork to show for an artist: their own, or else the newest of the albums on disk crediting
 * them with artwork among the `ARTIST_ART_ALBUMS` newest, and among those a release before credits
 * filed under them. An artist's albums are in the artist's own library, so whoever sees the artist
 * sees them. Reads up to two index ranges and `ARTIST_ART_ALBUMS` albums when the artist has no
 * artwork of their own.
 */
export const artistArt = async (
  db: DatabaseReader,
  artist: Doc<"artists">,
): Promise<string | null> => {
  if (artist.artHash !== null) return artist.artHash;

  const links = await db
    .query("albumArtists")
    .withIndex("by_artist_year", (q) => q.eq("artistId", artist._id))
    .order("desc")
    .take(ARTIST_ART_ALBUMS);

  const credited = await Promise.all(links.map(async (link) => db.get(link.albumId)));

  const legacy = await db
    .query("albums")
    .withIndex("by_artist_year", (q) => q.eq("artistId", artist._id).eq("artistKey", undefined))
    .order("desc")
    .take(ARTIST_ART_ALBUMS);

  return (
    [...credited, ...legacy].find(
      (album) => album !== null && album.artHash !== null && album.trackCount > 0,
    )?.artHash ?? null
  );
};

/**
 * Which of `trackIds` the person likes: one index range and at most one row each, which
 * `LIKED_READS` charges.
 */
export const likedAmong = async (
  db: DatabaseReader,
  userId: Id<"users">,
  trackIds: ReadonlyArray<Id<"tracks">>,
): Promise<ReadonlySet<Id<"tracks">>> => {
  const found = await Promise.all(
    [...new Set(trackIds)].map(async (trackId) =>
      db
        .query("likes")
        .withIndex("by_user_track", (q) => q.eq("userId", userId).eq("trackId", trackId))
        .first(),
    ),
  );

  return new Set(found.flatMap((like) => (like === null ? [] : [like.trackId])));
};

/**
 * Names people for one call, reading each once: their display name, or their username. Null for
 * someone whose account is gone.
 */
export const contributors = (
  db: DatabaseReader,
): ((userId: Id<"users">) => Promise<Contributor | null>) => {
  const known = new Map<Id<"users">, Promise<Contributor | null>>();

  return async (userId) => {
    const cached = known.get(userId);

    if (cached !== undefined) return cached;

    const found = db
      .get(userId)
      .then((user) =>
        user?.kind === "person" ? { id: user._id, name: user.displayName ?? user.username } : null,
      );

    known.set(userId, found);

    return found;
  };
};
