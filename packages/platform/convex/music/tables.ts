/**
 * Every table owned by the music domain (`music/schema.ts` and the `media/music-writer` rule).
 * Kept free of imports so both Convex and the oxlint plugin read the same list.
 */
export const MUSIC_TABLE_NAMES = [
  "artists",
  "albums",
  "tracks",
  "artistCredits",
  "creditParts",
  "creditTracks",
  "creditOverrides",
  "trackArtists",
  "albumArtists",
  "localLyrics",
  "lrclibLyrics",
  "lyricTimings",
  "lyricsSettings",
  "artistArtwork",
  "artistArtworkLookups",
  "artistArtworkSettings",
  "playlists",
  "playlistItems",
  "likes",
  "plays",
  "trackPlays",
  "albumPlays",
  "artistPlays",
  "listens",
  "radioStations",
  "radioFavorites",
  "radioRecentStations",
  "musicSleepTimers",
  "playQueues",
  "playQueueEntries",
] as const;

export type MusicTableName = (typeof MUSIC_TABLE_NAMES)[number];
