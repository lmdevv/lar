import { Option, Schema, Struct } from "effect";

import { AlbumId, ArtistId, TrackCredits, TrackId } from "@/downloads/sync/models";

import type { AlbumCard, ArtistCard, Track } from "@lar-media/music-core/models";

const ArtUrl = Schema.NullOr(Schema.String);

/** An opened song, album, or artist. */
export const RecentItem = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("track"),
    id: TrackId,
    title: Schema.String,
    artist: Schema.String,
    artistId: ArtistId,
    /** Absent from a song searched before the app kept credits, which credits `artistId`. */
    credits: Schema.optionalKey(TrackCredits),
    album: Schema.String,
    albumId: AlbumId,
    artUrl: ArtUrl,
    liked: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("album"),
    id: AlbumId,
    title: Schema.String,
    artist: Schema.String,
    year: Schema.NullOr(Schema.Int),
    artUrl: ArtUrl,
  }),
  Schema.Struct({
    kind: Schema.Literal("artist"),
    id: ArtistId,
    name: Schema.String,
    albumCount: Schema.Int,
    artUrl: ArtUrl,
    /** The artist's portrait, which stands in for `artUrl`; absent when they have none. */
    portraitUrl: Schema.optionalKey(ArtUrl),
  }),
]);

/** An opened song, album, or artist. */
export type RecentItem = typeof RecentItem.Type;

const StoredRecents = Schema.fromJsonString(Schema.Array(RecentItem));

const decodeStored = Schema.decodeUnknownOption(StoredRecents);

/** The stored list as written to the keychain. */
export const encodeRecents = Schema.encodeSync(StoredRecents);

/** The stored list, or none when nothing is stored or it no longer parses. */
export const decodeRecents = (stored: string | null): ReadonlyArray<RecentItem> =>
  Option.getOrElse(decodeStored(stored), () => []);

const MAX_RECENTS = 8;

/** Bytes one keychain value may hold before SecureStore refuses it. */
export const MAX_STORED_BYTES = 2000;

const utf8 = new TextEncoder();

/** A song as recently searched. */
export const recentTrack = (track: Track): RecentItem => ({
  kind: "track",
  ...Struct.pick(track, [
    "id",
    "title",
    "artist",
    "artistId",
    "credits",
    "album",
    "albumId",
    "artUrl",
    "liked",
  ]),
});

/** An album as recently searched. */
export const recentAlbum = (album: AlbumCard): RecentItem => ({
  kind: "album",
  id: album.id,
  title: album.title,
  artist: album.artist,
  year: album.year,
  artUrl: album.artUrl,
});

/**
 * An artist as recently searched, with only the image a row draws: each URL carries a ticket, and
 * three an artist would leave room for two artists in `MAX_STORED_BYTES`.
 */
export const recentArtist = (artist: ArtistCard): RecentItem => ({
  kind: "artist",
  ...Struct.pick(artist, ["id", "name", "albumCount"]),
  ...((artist.portraitUrl ?? null) === null
    ? { artUrl: artist.artUrl }
    : { artUrl: null, portraitUrl: artist.portraitUrl ?? null }),
});

/** The key that tells two entries are the same result. */
export const recentKey = (item: RecentItem): string => `${item.kind}:${item.id}`;

/**
 * `recents` with `item` moved to the front, once, keeping the newest entries that fit both the
 * count and the keychain's size. Opening the same result again refreshes its snapshot.
 */
export const rememberRecent = (
  recents: ReadonlyArray<RecentItem>,
  item: RecentItem,
): ReadonlyArray<RecentItem> => {
  const key = recentKey(item);
  const next = [item, ...recents.filter((entry) => recentKey(entry) !== key)].slice(0, MAX_RECENTS);

  while (next.length > 1 && utf8.encode(encodeRecents(next)).length > MAX_STORED_BYTES) next.pop();

  return next;
};
