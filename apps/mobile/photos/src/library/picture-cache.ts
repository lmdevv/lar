/**
 * Whose pictures the phone keeps. The pictures on disk are named by photo and not by person or
 * server, so they are deleted before another session of anyone shows any.
 */
import type { Keychain } from "@lar-media/mobile-core/keychain";

/** Where the pictures are, and the note of whose they are. */
interface PictureStore {
  /** Deletes every picture, on disk and in memory. False, or a rejection, when that did not work. */
  readonly clear: () => Promise<boolean>;
  readonly note: Pick<Keychain, "read" | "writeDurably">;
}

const OWNER = "pictures.owner";

/** The pictures the phone keeps, for one session of one person at a time. */
export interface PictureCache {
  /** Whether the pictures kept are `owner`'s, so theirs may be shown and kept. */
  readonly isOf: (owner: string) => boolean;
  /**
   * Makes the pictures kept those of `owner`, deleting any of another one. For null it deletes
   * whatever is there, also when nobody's were kept.
   * Answers whether that is so now: false when they could not be deleted, the keychain refused the
   * note, or someone else's turn came meanwhile.
   */
  readonly handTo: (owner: string | null) => Promise<boolean>;
}

/**
 * The pictures of one phone. A hand-over that does not end, as when the app is killed, starts again
 * with the next one: the note names nobody until the pictures are deleted.
 */
export const pictureCache = ({ clear, note }: PictureStore): PictureCache => {
  const readOwner = (): string | null => note.read(OWNER);

  /**
   * Notes whose they are. Answers whether the keychain took it: a note that only this launch knew
   * of would have the next one take these pictures for those of whoever the last note names.
   */
  const writeOwner = (owner: string | null): boolean => {
    try {
      note.writeDurably(OWNER, owner);

      return true;
    } catch {
      return false;
    }
  };

  let wanted = readOwner();
  let last: Promise<unknown> = Promise.resolve();

  const handOver = async (owner: string | null): Promise<boolean> => {
    if (wanted !== owner) return false;

    if (owner !== null && readOwner() === owner) return true;

    // Nobody's until they are deleted, so that none is kept for one person as they become another's.
    // They go also when the keychain refuses that, and then nobody else may add any.
    writeOwner(null);

    const isEmpty = await clear().catch(() => false);

    return isEmpty && wanted === owner && writeOwner(owner);
  };

  return {
    isOf: (owner) => wanted === owner && readOwner() === owner,
    handTo: (owner) => {
      wanted = owner;

      const next = last.then(() => handOver(owner));

      last = next;

      return next;
    },
  };
};
