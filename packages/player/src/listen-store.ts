import { Option, Schema } from "effect";

import type { EndedListen, ListenStore } from "./playback-controller";

/*
 * The stores a player keeps its starts not sent to the listening log yet in, and the text they
 * keep them as.
 */

const StoredListens = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      trackId: Schema.String,
      playbackId: Schema.NullOr(Schema.String),
      startedAt: Schema.Finite,
      endedAt: Schema.Finite,
      heardMs: Schema.Finite,
      end: Schema.Literals(["finished", "skipped", "stopped"]),
      autoplay: Schema.Boolean,
      session: Schema.Boolean,
      utcOffsetMinutes: Schema.Finite,
    }),
  ),
);

const decodeListens = Schema.decodeUnknownOption(StoredListens);

const encodeListens = Schema.encodeSync(StoredListens);

/** The starts `text` holds, as `writeListens` wrote them; none for text it can't read. */
export const readListens = (text: string | null): ReadonlyArray<EndedListen> =>
  Option.getOrElse(decodeListens(text), () => []);

/** `listens` as text to keep, or null for none, which takes away what was kept. */
export const writeListens = (listens: ReadonlyArray<EndedListen>): string | null =>
  listens.length === 0 ? null : encodeListens(listens);

/** A store that keeps them only while the page or app runs, where nothing can keep them longer. */
export const memoryListens = (): ListenStore => {
  let kept: ReadonlyArray<EndedListen> = [];

  return {
    takeLeft: () => Promise.resolve(kept),
    keep: (listens) => {
      kept = listens;
    },
  };
};

/** One slot of text that outlives the app, as a keychain entry. */
export interface ListenSlot {
  readonly read: () => string | null;
  /** Keeps `text`, or takes away what was kept for null. */
  readonly write: (text: string | null) => void;
}

/**
 * A store in `slot`, for an app that runs one player at a time, which takes what the player before
 * it kept there; one that keeps them only while the app runs without a slot.
 */
export const slotListens = (slot: ListenSlot | null): ListenStore =>
  slot === null
    ? memoryListens()
    : {
        takeLeft: () => Promise.resolve(readListens(slot.read())),
        keep: (listens) => {
          slot.write(writeListens(listens));
        },
      };
