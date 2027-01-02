import { artSource } from "@lar-media/music-core/media-url";
import type { HomeShelf } from "@lar-media/player/home-shelves";
import type { StreamQuality } from "@lar-media/player/stream-quality";

const FULL_SHELF_MIN = 4;

const QUALITY_CYCLE: ReadonlyArray<StreamQuality> = ["lossless", "high", "data-saver"];

const UPCOMING_OPACITY: ReadonlyArray<number> = [0.68, 0.68, 0.48, 0.32, 0.18];

const PAST_OPACITY: ReadonlyArray<number> = [0.46, 0.46, 0.3];

const FAR_UPCOMING_OPACITY = 0.12;

const MAX_STANZA_LINES = 4;

const shelfItemCount = (shelf: HomeShelf): number => {
  if ("albums" in shelf) return shelf.albums.length;

  if ("songs" in shelf) return shelf.songs.length;

  if ("artists" in shelf) return shelf.artists.length;

  return shelf.mixes.length;
};

/**
 * Moves sparse shelves (fewer than four items) after fuller ones while preserving relative order
 * within each group.
 */
export const orderHomeShelves = (shelves: ReadonlyArray<HomeShelf>): ReadonlyArray<HomeShelf> => {
  const full: Array<HomeShelf> = [];
  const sparse: Array<HomeShelf> = [];

  for (const shelf of shelves) {
    if (shelfItemCount(shelf) >= FULL_SHELF_MIN) {
      full.push(shelf);
    } else {
      sparse.push(shelf);
    }
  }

  return [...full, ...sparse];
};

/** Returns the resolved artwork URL of the first item across `shelves`, or undefined when none. */
export const firstShelfArtUrl = (
  mediaUrl: string,
  shelves: ReadonlyArray<HomeShelf>,
  artPx = 512,
): string | undefined => {
  for (const shelf of shelves) {
    if (shelf.kind === "rotation" || shelf.kind === "added" || shelf.kind === "neverPlayed") {
      const first = shelf.albums[0];

      if (first !== undefined) return artSource(mediaUrl, first.artUrl, artPx)?.uri;
    } else if (shelf.kind === "onRepeat" || shelf.kind === "forgotten") {
      const first = shelf.songs[0];

      if (first !== undefined) return artSource(mediaUrl, first.artUrl, artPx)?.uri;
    } else if (shelf.kind === "topArtists") {
      const first = shelf.artists[0];

      if (first !== undefined) return artSource(mediaUrl, first.artUrl, artPx)?.uri;
    } else {
      const first = shelf.mixes[0];

      if (first !== undefined) return artSource(mediaUrl, first.artUrl, artPx)?.uri;
    }
  }

  return undefined;
};

/** Resolves non-empty artwork URLs against `mediaUrl` at `artPx`, suitable for `cubeCovers`. */
export const resolveArtUrls = (
  mediaUrl: string,
  artUrls: ReadonlyArray<string | null | undefined>,
  artPx: number,
): ReadonlyArray<string> => {
  const resolved: Array<string> = [];

  for (const url of artUrls) {
    const uri = artSource(mediaUrl, url ?? null, artPx)?.uri;

    if (uri !== undefined) resolved.push(uri);
  }

  return resolved;
};

/** One song placed inside a Home song grid column with its original shelf index. */
export interface SongGridCell<Item> {
  readonly item: Item;
  readonly index: number;
}

/**
 * Splits up to `columns * rows` items across `columns` equal columns in reading order (left to
 * right across the top row, then the next row).
 */
export const songGridColumns = <Item>(
  items: ReadonlyArray<Item>,
  columns = 3,
  rows = 2,
): ReadonlyArray<ReadonlyArray<SongGridCell<Item>>> => {
  if (columns <= 0 || rows <= 0) return [];

  const buckets: Array<Array<SongGridCell<Item>>> = Array.from({ length: columns }, () => []);
  const limit = Math.min(items.length, columns * rows);

  for (let index = 0; index < limit; index += 1) {
    const item = items[index];
    const bucket = buckets[index % columns];

    if (item !== undefined && bucket !== undefined) {
      bucket.push({ item, index });
    }
  }

  return buckets;
};

/**
 * Falling opacity for an inactive synced lyric line based on its line distance from the active
 * line, or from where the song stands between lines (distance 0), fading top and bottom naturally without overlay gradients. Lines sung a while ago are gone.
 */
export const lyricLineOpacity = (distance: number, isPast: boolean): number => {
  const steps = Math.max(0, Math.round(Math.abs(distance)));

  return isPast ? (PAST_OPACITY[steps] ?? 0) : (UPCOMING_OPACITY[steps] ?? FAR_UPCOMING_OPACITY);
};

/**
 * Splits plain unsynced lyrics into short focusable blocks so D-pad navigation scrolls smoothly
 * through long songs.
 */
export const splitPlainLyrics = (text: string): ReadonlyArray<string> => {
  const trimmed = text.trim();

  if (trimmed === "") return [];

  const blocks: Array<string> = [];

  for (const rawStanza of trimmed.split(/\n{2,}/u)) {
    const lines = rawStanza
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");

    for (let index = 0; index < lines.length; index += MAX_STANZA_LINES) {
      blocks.push(lines.slice(index, index + MAX_STANZA_LINES).join("\n"));
    }
  }

  return blocks;
};

/** Cycles the streaming quality setting to the next option. */
export const nextStreamQuality = (current: StreamQuality): StreamQuality => {
  const index = QUALITY_CYCLE.indexOf(current);

  return QUALITY_CYCLE[(index + 1) % QUALITY_CYCLE.length] ?? "lossless";
};

/**
 * Returns a track's artist line when it should be shown: always in playlists (no album artist), or
 * on albums and Up Next only when the track's artist differs from the current one.
 */
export const trackArtistSubtitle = (
  trackArtist: string,
  albumArtist: string | undefined,
): string | undefined => {
  const cleaned = trackArtist.trim();

  if (cleaned === "") return undefined;

  if (albumArtist === undefined) return cleaned;

  return cleaned.toLowerCase() === albumArtist.trim().toLowerCase() ? undefined : cleaned;
};

const stripQuery = (url: string): string => {
  const queryIndex = url.indexOf("?");

  return queryIndex === -1 ? url : url.slice(0, queryIndex);
};

/**
 * Checks whether two artwork URLs point to the same underlying image, ignoring resize query
 * parameters so hero and thumbnail URLs of the same cover match.
 */
export const sameArtUrl = (
  first: string | null | undefined,
  second: string | null | undefined,
): boolean => {
  if (first === null || first === undefined || first === "") return false;

  if (second === null || second === undefined || second === "") return false;

  return first === second || stripQuery(first) === stripQuery(second);
};

/** Whole-row capacity and total height fitted within a vertical region. */
export interface WholeRowFit {
  readonly count: number;
  readonly height: number;
}

/** Returns how many whole rows of `rowHeight` fit within `availableHeight` and their combined height. */
export const fitWholeRows = (availableHeight: number, rowHeight: number): WholeRowFit => {
  if (availableHeight <= 0 || rowHeight <= 0) return { count: 0, height: 0 };

  const count = Math.floor(availableHeight / rowHeight);

  return { count, height: count * rowHeight };
};

/**
 * Returns the combined height of the leading shelves that fit completely inside `availableHeight`,
 * preventing a lower shelf from starting half-clipped at the bottom of the first viewport.
 */
export const fitWholeShelves = (
  availableHeight: number,
  shelfHeights: ReadonlyArray<number>,
): number => {
  if (availableHeight <= 0 || shelfHeights.length === 0) return 0;

  let total = 0;

  for (const height of shelfHeights) {
    if (height <= 0) continue;

    if (total + height > availableHeight) break;

    total += height;
  }

  return total > 0 ? total : availableHeight;
};

/** Combines a track's artist and album for the Library Songs subtitle line. */
export const songArtistAlbum = (artist: string, album: string): string | undefined => {
  const parts = [artist.trim(), album.trim()].filter((part) => part !== "");

  return parts.length === 0 ? undefined : parts.join(" · ");
};
