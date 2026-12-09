import type { MusicCommands, QueueState, Track } from "./playback-controller";

/**
 * A browser-only queue that can select only the songs supplied by the guest playback reads. It
 * plays them in the share's order, or shuffled: shuffling reorders the same songs and adds none.
 */
export class GuestQueue<T extends Track> {
  readonly #tracks: ReadonlyArray<T>;
  readonly #changed: (state: QueueState<T>) => void;
  /** The share's songs in play order: the share's own, or shuffled from the song that started. */
  #order: ReadonlyArray<T>;
  #shuffle = false;
  #current: string | null;

  constructor(tracks: ReadonlyArray<T>, changed: (state: QueueState<T>) => void) {
    this.#tracks = [...tracks];
    this.#order = this.#tracks;
    this.#current = tracks[0]?.id ?? null;
    this.#changed = changed;
  }

  /** The complete permitted queue in play order, with autoplay and repeat off. */
  state(): QueueState<T> {
    return {
      entries: this.#order.map((track) => ({ itemId: track.id, autoplay: false, track })),
      complete: true,
      current: this.#current,
      shuffle: this.#shuffle,
      repeat: "off",
      autoplay: false,
    };
  }

  /** Details already read within the share; no catalog request is made. */
  track = async (id: string): Promise<T> => {
    const track = this.#tracks.find((song) => song.id === id);

    if (track === undefined) throw new Error("This song isn't available");

    return track;
  };

  /** Selects a permitted song without creating a household queue. */
  jump = async (id: string): Promise<void> => {
    const track = await this.track(id);
    this.#current = track.id;
    this.#changed(this.state());
  };

  /**
   * Starts the share's songs at `index`, which must name them all in the share's order. `shuffle`
   * plays the rest in a random order after that song; undefined keeps shuffle as it is.
   */
  play: MusicCommands["play"] = async (ids, index, shuffle) => {
    if (ids.length !== this.#tracks.length || ids.some((id, at) => id !== this.#tracks[at]?.id))
      throw new Error("This queue isn't available");
    const id = ids[index ?? 0];

    if (id === undefined) throw new Error("This song isn't available");
    const first = await this.track(id);
    this.#shuffle = shuffle ?? this.#shuffle;

    this.#order = this.#shuffle
      ? [first, ...shuffled(this.#tracks.filter((track) => track !== first))]
      : this.#tracks;

    await this.jump(id);

    return { current: id };
  };
}

/** A copy of `items` in a uniformly random order (Fisher–Yates). */
const shuffled = <T>(items: ReadonlyArray<T>): ReadonlyArray<T> => {
  const copy = [...items];

  for (let at = copy.length - 1; at > 0; at -= 1) {
    const other = Math.floor(Math.random() * (at + 1));
    const item = copy[at];
    const swap = copy[other];

    if (item === undefined || swap === undefined) continue;
    copy[at] = swap;
    copy[other] = item;
  }

  return copy;
};
