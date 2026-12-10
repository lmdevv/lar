import type { ArtistCard, Track } from "@/lib/models";

const SECOND = 1000;

const MINUTE = 60 * SECOND;

const HOUR = 60 * MINUTE;

const DAY = 24 * HOUR;

const numbers = new Intl.NumberFormat("en-US");

/** A count with thousands separators, such as `41,902`. */
export const formatCount = (value: number): string => numbers.format(value);

/** A song length or position as `m:ss`, or `h:mm:ss` past an hour. */
export const formatDuration = (ms: number): string => {
  const total = Math.max(0, Math.floor(ms / SECOND));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");

  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${minutes}:${seconds}`;
};

/** A long total such as `45 min`, `4 h 12 min`, or `3 days 4 h`. */
export const formatTotal = (ms: number): string => {
  if (ms >= DAY) {
    const days = Math.floor(ms / DAY);
    const hours = Math.floor((ms % DAY) / HOUR);

    return `${days} ${days === 1 ? "day" : "days"}${hours > 0 ? ` ${hours} h` : ""}`;
  }

  if (ms >= HOUR) {
    const hours = Math.floor(ms / HOUR);
    const minutes = Math.round((ms % HOUR) / MINUTE);

    return minutes > 0 ? `${hours} h ${minutes} min` : `${hours} h`;
  }

  return `${Math.max(1, Math.round(ms / MINUTE))} min`;
};

/** `1 song` or `12 songs`; works for any noun with a regular plural. */
export const plural = (count: number, noun: string): string =>
  `${formatCount(count)} ${count === 1 ? noun : `${noun}s`}`;

/**
 * What an artist's card counts: their albums, or the songs crediting them when no album does, as
 * for an artist who only features on others' songs.
 */
export const artistCount = (artist: Pick<ArtistCard, "albumCount" | "trackCount">): string =>
  artist.albumCount === 0 && artist.trackCount !== undefined
    ? plural(artist.trackCount, "song")
    : plural(artist.albumCount, "album");

/**
 * The short quality label shown in badges: `FLAC 24/96` for lossless files with known depth and
 * rate, `MP3 320` for lossy files with a bitrate, otherwise the codec.
 */
export const formatQuality = (
  track: Pick<Track, "codec" | "lossless" | "bitDepth" | "sampleRate" | "bitrate">,
): string => {
  const codec = track.codec.toUpperCase();

  if (track.lossless && track.bitDepth !== null && track.sampleRate !== null) {
    return `${codec} ${track.bitDepth}/${Math.floor(track.sampleRate / 1000)}`;
  }

  if (track.bitrate !== null) return `${codec} ${Math.round(track.bitrate / 1000)}`;

  return codec;
};

const dates = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });

/** A short calendar date such as `2 Oct`. */
const formatDate = (ms: number): string => dates.format(ms);

/** `just now`, `5 min ago`, `3 h ago`, `Yesterday`, or a short date for anything older. */
export const formatAgo = (ms: number, now: number = Date.now()): string => {
  const elapsed = now - ms;

  if (elapsed < MINUTE) return "just now";

  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)} min ago`;

  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)} h ago`;

  if (elapsed < 2 * DAY) return "Yesterday";

  if (elapsed < 7 * DAY) return `${Math.floor(elapsed / DAY)} days ago`;

  return formatDate(ms);
};

/** `Good morning`, `Good afternoon`, or `Good evening` for the local hour. */
export const greeting = (ms: number): string => {
  const hour = new Date(ms).getHours();

  if (hour < 5 || hour >= 18) return "Good evening";

  return hour < 12 ? "Good morning" : "Good afternoon";
};

/** The first character of a name, for avatars: a whole one, even an emoji's two code units. */
export const initial = (name: string): string => Array.from(name.trim())[0]?.toUpperCase() ?? "?";
