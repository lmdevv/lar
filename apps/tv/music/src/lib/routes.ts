import { countOf } from "@lar-media/music-core/format";
import type { AlbumId, ArtistId, PlaylistId } from "@lar-media/music-core/models";

/** Supported entity kinds for `/detail/[kind]/[id]`. */
export type MusicDetailKind = "album" | "artist" | "playlist";

/** Parses a dynamic route parameter into a valid `MusicDetailKind`, or null. */
export const parseMusicDetailKind = (value: string | undefined): MusicDetailKind | null => {
  if (value === "album" || value === "artist" || value === "playlist") return value;

  return null;
};

/** Builds the route path to an album detail screen. */
export const albumRoute = (albumId: AlbumId): `/detail/album/${string}` =>
  `/detail/album/${encodeURIComponent(albumId)}`;

/** Builds the route path to an artist detail screen. */
export const artistRoute = (artistId: ArtistId): `/detail/artist/${string}` =>
  `/detail/artist/${encodeURIComponent(artistId)}`;

/** Builds the route path to a playlist detail screen. */
export const playlistRoute = (playlistId: PlaylistId): `/detail/playlist/${string}` =>
  `/detail/playlist/${encodeURIComponent(playlistId)}`;

/** Formats milliseconds as `M:SS` or `H:MM:SS` for the Now Playing clock and track rows. */
export const formatClock = (ms: number): string => {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${String(hours)}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }

  return `${String(minutes)}:${String(seconds).padStart(2, "0")}`;
};

/** Formats a collection runtime compactly as `12m`, `1h 5m`, or `2h`, or empty when zero. */
export const formatDurationShort = (ms: number): string => {
  if (!Number.isFinite(ms) || ms <= 0) return "";

  const totalMinutes = Math.max(1, Math.round(ms / 60_000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;

  if (hours === 0) return `${String(minutes)}m`;

  if (minutes === 0) return `${String(hours)}h`;

  return `${String(hours)}h ${String(minutes)}m`;
};

/** Builds the metadata line under an album or playlist title, such as `2010 · 8 songs · 12m`. */
export const collectionMeta = ({
  year,
  songCount,
  durationMs,
}: {
  readonly year?: number | null | undefined;
  readonly songCount: number;
  readonly durationMs?: number | undefined;
}): string => {
  const parts: Array<string> = [];

  if (year !== null && year !== undefined && year > 0) parts.push(String(year));

  parts.push(countOf(songCount, "song"));

  const runtime = durationMs === undefined ? "" : formatDurationShort(durationMs);

  if (runtime !== "") parts.push(runtime);

  return parts.join(" · ");
};

/** Clamps a sought playback position in milliseconds to `[0, durationMs]`. */
export const clampSeekPosition = (positionMs: number, durationMs: number): number => {
  if (!Number.isFinite(positionMs) || positionMs <= 0) return 0;

  if (!Number.isFinite(durationMs) || durationMs <= 0) return positionMs;

  return Math.min(positionMs, durationMs);
};
