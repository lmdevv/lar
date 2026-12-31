import { momentTitle } from "./dates";
import type { Tile, TileState } from "./tile";

const SECOND = 1000;

const MINUTE = 60;

const HOUR = 60 * MINUTE;

const twoDigits = (value: number): string => String(value).padStart(2, "0");

/** A video's length, such as `0:07`, `12:30`, or `1:02:03`. */
export const lengthOf = (durationMs: number): string => {
  const seconds = Math.round(durationMs / SECOND);
  const hours = Math.floor(seconds / HOUR);
  const minutes = Math.floor((seconds % HOUR) / MINUTE);
  const rest = twoDigits(seconds % MINUTE);

  return hours > 0 ? `${hours}:${twoDigits(minutes)}:${rest}` : `${minutes}:${rest}`;
};

const STATE_WORDS = {
  processing: ", not ready yet",
  ready: "",
  failed: ", can't be shown",
} as const satisfies Record<TileState, string>;

const KIND_WORDS = { photo: "Photo", video: "Video", live: "Live Photo" } as const;

/** A tile's accessible name, such as `Favorite video, 0:12, Wednesday, July 3, 2024 at 2:05 PM`. */
export const nameOfTile = (tile: Tile): string => {
  const word = KIND_WORDS[tile.live ? "live" : tile.kind];
  const kind = tile.favorite ? `Favorite ${tile.live ? word : tile.kind}` : word;

  const length =
    tile.kind === "video" && tile.durationMs !== null ? `, ${lengthOf(tile.durationMs)}` : "";

  return `${kind}${length}, ${momentTitle(tile.takenAt)}${STATE_WORDS[tile.state]}`;
};
