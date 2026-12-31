/** Takes back what one change did, as far as that still can be. Settles once it is over. */
export type TakeBack = () => Promise<void>;

/** A change a person made, which can be taken back from when it is made until it is forgotten. */
interface MadeChange {
  /**
   * Done once every change that was taken back before this one was made is back, and all that was
   * asked of its photos before is done.
   */
  readonly turn: Promise<void>;
  /**
   * Hears how the change went: what takes it back, or null when it did nothing.
   *
   * @returns Whether to offer taking it back: not when it did nothing, or the person did so already.
   */
  readonly settle: (takeBack: TakeBack | null) => boolean;
  readonly takeBack: () => void;
  readonly forget: () => void;
  /** Tries again what was left of taking it back, once all asked of its photos by then is done. */
  readonly again: (takeBack: TakeBack) => Promise<void>;
}

/**
 * The changes that can be taken back, in the order they were made. One whose answer is still on its
 * way is taken back when it is here, and any taken back after it wait for that. So does a change made
 * after it, by its `turn`.
 *
 * A change can take the server several commands, so whatever is asked of a photo also waits for what
 * was asked of it before. The server has it all in the person's order, and what is for other photos
 * waits for none of it. Each thing waits only for things asked before it, so no two ever wait for
 * each other.
 */
export const undoList = () => {
  const made = new Set<MadeChange>();
  let last: Promise<void> = Promise.resolve();
  /** What was last asked of each photo, until it is done. */
  const asked = new Map<string, Promise<void>>();

  /** Does something with some photos once all that was asked of them before is done. */
  const inLine = (ids: ReadonlyArray<string>, act: () => Promise<void>): Promise<void> => {
    const before = new Set(ids.flatMap((id) => asked.get(id) ?? []));

    const goOn = async (): Promise<void> => {
      await Promise.all(before);
      await act();

      for (const id of ids) if (asked.get(id) === over) asked.delete(id);
    };

    const over = goOn();

    for (const id of ids) asked.set(id, over);

    return over;
  };

  return {
    /**
     * Adds a change to some photos as it is made. `onTaken` hears that the person takes it back, and
     * `over` is done once that is.
     */
    add: (ids: ReadonlyArray<string>, onTaken: (over: Promise<void>) => void): MadeChange => {
      const { promise: answer, resolve } = Promise.withResolvers<TakeBack | null>();
      const { promise: turn, resolve: begin } = Promise.withResolvers<void>();
      const undone = last;

      void inLine(ids, async () => {
        await undone;
        begin();
        await answer;
      });

      const change: MadeChange = {
        turn,
        settle: (takeBack) => {
          resolve(takeBack);

          if (takeBack === null) made.delete(change);

          return made.has(change);
        },
        takeBack: () => {
          if (!made.delete(change)) return;

          const before = last;

          last = inLine(ids, async () => {
            await before;

            const back = await answer;

            await back?.();
          });

          onTaken(last);
        },
        forget: () => void made.delete(change),
        again: (takeBack) => inLine(ids, takeBack),
      };

      made.add(change);

      return change;
    },
    isEmpty: () => made.size === 0,
    /** Done once everything that is asked of any photo by now is. */
    settled: async (): Promise<void> => {
      await Promise.all(asked.values());
    },
    /** Takes back the change made last. */
    takeLatest: () => [...made].at(-1)?.takeBack(),
  };
};
