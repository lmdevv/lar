import type { PhotoFile } from "@lar-media/contracts/photo-seal";

/** What a tile's image is made from: a photo, or a video's first frame. */
type TileKind = "photo" | "video";

/**
 * How far the server is with a tile: still making its images, done, or unable to read the file,
 * whose original it keeps.
 */
export type TileState = "processing" | "ready" | "failed";

/** One of a photo's files on the media server, and what opens it. */
export interface PictureFile extends PhotoFile {
  readonly seal: string;
  /** The album the photo was read from, when it may be lent there; its address then names it. */
  readonly albumId?: string;
}

/** What the timeline orders photos by, as the server does: no two photos have the same. */
export interface Moment {
  /** The wall-clock time where it was taken, in epoch milliseconds as if that clock were UTC. */
  readonly takenAt: number;
  /** Orders the photos of one time. It is a photo's own, and never changes. */
  readonly tie: string;
}

/** Whether `one` was taken after `other`, by the order the server has them in. */
export const isNewer = (one: Moment, other: Moment): boolean =>
  one.takenAt === other.takenAt ? one.tie > other.tie : one.takenAt > other.takenAt;

/** Which photos a list starts with. An album tells its story from the oldest on. */
export type Order = "newest" | "oldest";

/** Whether `one` is before `other` in a list in `order`. */
export const isBefore = (order: Order, one: Moment, other: Moment): boolean =>
  order === "newest" ? isNewer(one, other) : isNewer(other, one);

/** Whether the month `one` is before `other` in a list in `order`. */
export const isMonthBefore = (order: Order, one: string, other: string): boolean =>
  order === "newest" ? one > other : one < other;

/** One photo or video in the timeline. */
export interface Tile extends Moment {
  readonly id: string;
  readonly kind: TileKind;
  /** The picture's size in pixels as it is shown, turned upright; 0 while the server hasn't read it. */
  readonly width: number;
  readonly height: number;
  /** A video's length; null for a photo. */
  readonly durationMs: number | null;
  /** Whether it is a Live Photo, whose clip the viewer plays. */
  readonly live: boolean;
  /** A ThumbHash of the picture in base64, drawn until the image arrives. */
  readonly blur: string | null;
  readonly favorite: boolean;
  readonly state: TileState;
  /** Whether it is in the person's own vault, where it can be archived or put in the trash. */
  readonly inVault: boolean;
  /** Whether only the album it is in shows it to the person, who then can't put it back there. */
  readonly lent: boolean;
  /** For a photo in the trash, the earliest time it is deleted for good; null for any other. */
  readonly goesAt: number | null;
  /** The grid's small picture; null until the server has made one. */
  readonly thumb: PictureFile | null;
  /** The screen's large picture, made with the small one. */
  readonly preview: PictureFile | null;
}

/** How many photos a month holds, whether or not their tiles are loaded. */
export interface MonthBucket {
  /** The month as `YYYY-MM`. */
  readonly month: string;
  readonly count: number;
}

/** The tiles loaded for a month: its first ones, without gaps, in the list's order. */
export interface MonthTiles {
  readonly tiles: ReadonlyArray<Tile>;
  /** Whether these are all the month holds. */
  readonly done: boolean;
}

/** Tiles the timeline needs: the first `count` of a month, or as many as it holds. */
export interface Want {
  readonly month: string;
  readonly count: number;
}

/** Where a tile is: its month and id. */
export interface Spot {
  readonly month: string;
  readonly id: string;
}

/** A photo a person pointed at, as it was then, which holds its place when the photo is gone. */
export interface Picked extends Tile, Spot {}
