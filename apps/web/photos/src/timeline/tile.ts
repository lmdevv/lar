/** What a tile's image is made from: a photo, or a video's first frame. */
type TileKind = "photo" | "video";

/**
 * How far the server is with a tile: still making its images, done, or unable to read the file,
 * whose original it keeps.
 */
export type TileState = "processing" | "ready" | "failed";

/** One photo or video in the timeline. */
export interface Tile {
  readonly id: string;
  /** The wall-clock time where it was taken, in epoch milliseconds as if that clock were UTC. */
  readonly takenAt: number;
  readonly kind: TileKind;
  /** The picture's size in pixels as it is shown, turned upright; 0 while the server hasn't read it. */
  readonly width: number;
  readonly height: number;
  /** A video's length; null for a photo. */
  readonly durationMs: number | null;
  /** A ThumbHash of the picture in base64, drawn until the image arrives. */
  readonly blur: string | null;
  readonly favorite: boolean;
  readonly state: TileState;
  /** The thumbnail's address; null until the server has made one. */
  readonly src: string | null;
}

/** How many photos a month holds, whether or not their tiles are loaded. */
export interface MonthBucket {
  /** The month as `YYYY-MM`. */
  readonly month: string;
  readonly count: number;
}

/** The tiles loaded for a month: its newest ones, without gaps, in the timeline's order. */
export interface MonthTiles {
  readonly tiles: ReadonlyArray<Tile>;
  /** Whether these are all the month holds. */
  readonly done: boolean;
}

/** Tiles the timeline needs: the newest `count` of a month, or as many as it holds. */
export interface Want {
  readonly month: string;
  readonly count: number;
}

/** Where a tile is: its month and id. */
export interface Spot {
  readonly month: string;
  readonly id: string;
}

/** A photo a person pointed at, with its date then, which holds its place when the photo is gone. */
export interface Picked extends Spot {
  readonly takenAt: number;
}
