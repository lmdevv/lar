import { Option, Schema, Struct } from "effect";

import { AlbumId, ArtistId, TrackCredits, TrackId } from "@/downloads/sync/models";

import type { Track } from "@lar-media/music-core/models";

/** What the sheet needs to know about the song. */
export type SheetSong = Pick<
  Track,
  "id" | "title" | "artist" | "artistId" | "credits" | "album" | "albumId" | "liked"
>;

/** Where Song actions was opened from: a song row, or Now Playing (which also offers Jam). */
export type SongSheetOrigin = "row" | "player";

/** The parsed song actions route: the song and where its sheet was opened from. */
export interface SongSheet {
  readonly song: SheetSong;
  readonly origin: SongSheetOrigin;
}

const SheetParams = Schema.Struct({
  id: TrackId,
  title: Schema.String,
  artist: Schema.String,
  artistId: ArtistId,
  /** The song's credits as JSON; absent for a song without them, which credits `artistId`. */
  credits: Schema.optionalKey(Schema.fromJsonString(TrackCredits)),
  album: Schema.String,
  albumId: AlbumId,
  liked: Schema.Literals(["1", "0"]),
  origin: Schema.optionalKey(Schema.Literals(["row", "player"])),
});

const decodeParams = Schema.decodeUnknownOption(SheetParams);

const encodeParams = Schema.encodeSync(SheetParams);

/** Only Now Playing sets the origin. A link without one opens the regular song actions. */
export const songSheetParams = (
  song: SheetSong,
  origin: SongSheetOrigin = "row",
): typeof SheetParams.Encoded => {
  const base = {
    ...Struct.pick(song, ["id", "title", "artist", "artistId", "credits", "album", "albumId"]),
    liked: song.liked ? ("1" as const) : ("0" as const),
  };

  return encodeParams(origin === "player" ? { ...base, origin } : base);
};

/** Route params as Expo Router reads them. */
type RouteParams = Readonly<Record<string, string | ReadonlyArray<string> | undefined>>;

/** The song and origin the sheet's params describe, or null when they don't describe one. */
export const parseSongSheet = (params: RouteParams): SongSheet | null =>
  Option.getOrNull(
    Option.map(decodeParams(params), ({ liked, origin, ...song }) => ({
      song: { ...song, liked: liked === "1" },
      origin: origin ?? "row",
    })),
  );
