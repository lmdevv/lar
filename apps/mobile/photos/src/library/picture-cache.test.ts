import { openKeychains } from "@lar-media/mobile-core/keychains";
import type { SecureStoreModule } from "@lar-media/mobile-core/keychains";
import * as fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import { pictureCache } from "./picture-cache";

interface Disk {
  readonly pictures: Set<string>;
  /** Every note the keychain took, in order. */
  readonly notes: Array<string>;
  /** Whether pictures can be deleted. */
  works: boolean;
  /** Whether the keychain refuses each write, as it does on a phone not unlocked since it started. */
  refuses: boolean;
}

/** A phone's disk: its pictures by whose they are, and the keychain, which outlive the app. */
const diskOf = () => {
  const disk: Disk = { pictures: new Set(), notes: [], works: true, refuses: false };

  const setItem = (_key: string, value: string): void => {
    if (disk.refuses) throw new Error("errSecInteractionNotAllowed");

    disk.notes.push(value);
  };

  const keychain: SecureStoreModule = {
    AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
    getItem: () => disk.notes.at(-1) ?? null,
    setItem,
    getItemAsync: async () => null,
    setItemAsync: async () => undefined,
    deleteItemAsync: async () => undefined,
  };

  const clear = async (): Promise<boolean> => {
    await Promise.resolve();

    if (disk.works) disk.pictures.clear();

    return disk.works;
  };

  /** What a launch of the app opens: the keychain is read anew, and the disk is as it was left. */
  const launch = (over: Partial<Pick<Parameters<typeof pictureCache>[0], "clear">> = {}) =>
    pictureCache({
      clear,
      note: openKeychains(keychain, { own: null, shared: null }).own,
      ...over,
    });

  return { disk, clear, launch };
};

describe("the pictures a phone keeps", () => {
  it("stay with the session they are of, launch after launch", async () => {
    const { disk, launch } = diskOf();

    expect(await launch().handTo("lucia")).toBe(true);
    disk.pictures.add("lucia");

    const nextLaunch = launch();

    expect(nextLaunch.isOf("lucia")).toBe(true);
    expect(await nextLaunch.handTo("lucia")).toBe(true);
    expect([...disk.pictures]).toEqual(["lucia"]);
  });

  it("are deleted when nobody is signed in", async () => {
    const { disk, launch } = diskOf();
    const cache = launch();

    await cache.handTo("lucia");
    disk.pictures.add("lucia");
    expect(await cache.handTo(null)).toBe(true);
    expect([disk.notes.at(-1), disk.pictures.size, cache.isOf("lucia")]).toEqual(["", 0, false]);
  });

  it("are deleted again when one came late, as from a download that was on its way", async () => {
    const { disk, launch } = diskOf();
    const cache = launch();

    await cache.handTo(null);
    disk.pictures.add("lucia");
    expect(await cache.handTo(null)).toBe(true);
    expect(disk.pictures.size).toBe(0);
  });

  it("are never another's, whoever comes and goes, however fast, and whenever the app ends", async () => {
    const step = fc.record({
      who: fc.constantFrom("lucia", "aiko", "ben", null),
      waits: fc.boolean(),
      ends: fc.boolean(),
      works: fc.boolean(),
      refuses: fc.boolean(),
    });

    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 12 }), async (steps) => {
        const { disk, launch } = diskOf();
        let cache = launch();

        const take = async ({ who, waits, ends, works, refuses }: (typeof steps)[number]) => {
          disk.works = works;
          disk.refuses = refuses;

          const handed = cache.handTo(who);

          if (waits) await handed;

          if (who !== null && cache.isOf(who)) {
            expect([...disk.pictures].filter((owner) => owner !== who)).toEqual([]);
            disk.pictures.add(who);
          }

          if (ends) {
            await handed;
            cache = launch();
          }
        };

        await steps.reduce((before, one) => before.then(() => take(one)), Promise.resolve());
      }),
    );
  });

  it("are not one's for whom they were being deleted once another one's turn came", async () => {
    const { disk, clear, launch } = diskOf();
    const deleted: Array<() => void> = [];

    const cache = launch({
      clear: async () => {
        await new Promise<void>((resolve) => deleted.push(resolve));

        return clear();
      },
    });

    const first = cache.handTo("lucia");

    await vi.waitFor(() => expect(deleted).toHaveLength(1));

    const second = cache.handTo("aiko");

    deleted[0]?.();
    expect(await first).toBe(false);
    await vi.waitFor(() => expect(deleted).toHaveLength(2));
    deleted[1]?.();
    expect(await second).toBe(true);
    // An app that ended between the two would else have left a note of one who is not there.
    expect(disk.notes).toEqual(["", "", "aiko"]);
  });

  it("are not another's at the next launch when the keychain refused to note whose they are", async () => {
    const { disk, launch } = diskOf();
    const first = launch();

    await first.handTo("lucia");
    disk.pictures.add("lucia");
    disk.refuses = true;
    expect(await first.handTo("aiko")).toBe(false);
    expect([disk.pictures.size, first.isOf("aiko")]).toEqual([0, false]);

    // The next launch takes the pictures for those of Lucia, and none of Aiko's was let in.
    disk.refuses = false;
    expect(await launch().handTo("lucia")).toBe(true);
    expect(disk.pictures.size).toBe(0);
  });

  it("are not shown when deleting those of another fails outright", async () => {
    const { disk, launch } = diskOf();

    disk.notes.push("lucia");

    const cache = launch({ clear: () => Promise.reject(new Error("no disk")) });

    expect(await cache.handTo("aiko")).toBe(false);
    expect([disk.notes.at(-1), cache.isOf("aiko")]).toEqual(["", false]);
  });

  it("are not shown while those of another could not be deleted", async () => {
    const { disk, launch } = diskOf();
    const cache = launch();

    await cache.handTo("lucia");
    disk.works = false;
    expect(await cache.handTo("aiko")).toBe(false);
    expect(cache.isOf("aiko")).toBe(false);
    disk.works = true;
    expect(await cache.handTo("aiko")).toBe(true);
  });
});
