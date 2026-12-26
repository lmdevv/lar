import { describe, expect, it } from "vitest";

import { api, internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { inOrder } from "../../convex/core/lib/inOrder";
import { logMark, usageSince } from "../admin";
import { member } from "../devices";
import type { Session } from "../probe";
import { unique } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import type { CoreStack } from "../stack-env";
import {
  addPhotos,
  albumPage,
  fillAlbum,
  makeAlbum,
  makeLibrary,
  makeVault,
  shareAlbum,
  storedAlbum,
} from "./seed";

const stack = coreStackFromEnvFile();

/** Photos in one album: enough that a call which read all of them would go past every bound here. */
const PHOTOS = 2000;

const ALBUMS = 50;

/** Photos each of them has: five times what a page of albums looks at for a cover. */
const LISTED = 100;

const JULY = Date.UTC(2024, 6, 15);

const minutely = (count: number) =>
  Array.from({ length: count }, (_, n) => ({
    name: `IMG_${n}.HEIC`,
    takenAt: JULY + n * 60_000,
  }));

type Measured = Parameters<typeof usageSince>[2];

/** Runs `call` once, prints what it cost, and answers that. How long it took is not in it. */
const measure = async (
  core: CoreStack,
  label: string,
  callable: Measured,
  call: () => Promise<object | null>,
) => {
  const mark = await logMark(core);

  await call();

  const usage = await usageSince(core, mark, callable, 1);
  const reads = Math.max(...usage.map((one) => one.reads));
  const bytes = Math.max(...usage.map((one) => one.bytes));
  const writes = Math.max(...usage.map((one) => one.writes));

  process.stdout.write(
    `${label}: ${reads} documents, ${(bytes / 1024).toFixed(0)} KiB, ${writes} writes\n`,
  );

  return { reads, bytes, writes };
};

const KIB = 1024;

describe.skipIf(stack === undefined)("an album's cost", { timeout: 120_000 }, () => {
  it("is what the call shows or changes, and not the whole album", async () => {
    if (stack === undefined) return;

    const [owner, viewer] = await Promise.all([
      member(stack, "large-owner"),
      member(stack, "large-viewer"),
    ]);

    const vaultId = await makeVault(stack, owner.userId);
    const albumId = await makeAlbum(owner);

    await addPhotos(stack, vaultId, minutely(PHOTOS));
    await fillAlbum(stack, albumId, vaultId);
    await shareAlbum(owner, albumId, viewer);

    const more = await addPhotos(stack, vaultId, minutely(200));
    const change = { albumId, photoIds: [...more] };
    const { client } = owner.signedIn;
    const { albums } = api.photos;
    const { continueCursor } = await albumPage(viewer, albumId, { numItems: 199, cursor: null });

    const costs = [
      await measure(stack, "add 200", albums.addPhotos, () =>
        client.mutation(albums.addPhotos, change),
      ),
      await measure(stack, "first page of 200", albums.items, () => albumPage(viewer, albumId)),
      await measure(stack, "next page of 200", albums.items, () =>
        albumPage(viewer, albumId, { numItems: 200, cursor: continueCursor }),
      ),
      await measure(stack, "take 200 out", albums.removePhotos, () =>
        client.mutation(albums.removePhotos, change),
      ),
    ];

    for (const { reads, bytes, writes } of costs) {
      expect(reads).toBeLessThan(500);
      expect(bytes).toBeLessThan(400 * KIB);
      expect(writes).toBeLessThan(250);
    }

    const cover = await measure(stack, "the album itself", albums.get, () =>
      client.query(albums.get, { albumId }),
    );

    expect(cover.reads).toBeLessThan(30);

    const purged = await measure(stack, "delete it", internal.photos.albums.purgeEntries, () =>
      client.mutation(albums.remove, { albumId }),
    );

    // Deleting an entry reads it once more.
    expect(purged.reads).toBeLessThan(1200);
    expect(purged.writes).toBeLessThan(600);

    await expect
      .poll(async () => (await storedAlbum(stack, albumId)).entries, {
        timeout: 60_000,
        interval: 200,
      })
      .toBe(0);
  });

  it(`stays small for ${ALBUMS} albums on a page, whatever the viewer sees of them`, async () => {
    if (stack === undefined) return;
    const core = stack;

    const [owner, viewer] = await Promise.all([
      member(core, "many-owner"),
      member(core, "many-viewer"),
    ]);

    const libraryId = await makeLibrary(core, owner, `Unseen ${unique()}`);
    const photoIds = await addPhotos(core, libraryId, minutely(LISTED));

    const albums = await inOrder(
      Array.from({ length: ALBUMS }, (_, n) => n),
      async (n) => {
        const albumId = await makeAlbum(owner, photoIds, `Album ${n}`);

        await shareAlbum(owner, albumId, viewer);

        return albumId;
      },
    );

    /** What listing the albums costs `who`, who sees `cover` on each. */
    const costOf = (label: string, who: Session, cover: Id<"photos"> | undefined) =>
      measure(core, `${ALBUMS} albums for ${label}`, api.photos.albums.list, async () => {
        const { page } = await who.signedIn.client.query(api.photos.albums.list, {
          paginationOpts: { numItems: ALBUMS, cursor: null },
        });

        // Albums other tests share with everyone may be on the page too.
        const mine = page.filter(({ id }) => albums.includes(id));

        expect(page).toHaveLength(ALBUMS);
        expect(mine.length).toBeGreaterThan(ALBUMS / 2);
        expect(mine.map((album) => album.cover?.id)).toEqual(mine.map(() => cover));

        return null;
      });

    // The viewer sees none of the photos, so their list looks at as many for each cover as it may.
    const costs = [
      await costOf("a viewer of none of their photos", viewer, undefined),
      await costOf("their owner", owner, photoIds.at(-1)),
    ];

    for (const { reads, bytes } of costs) {
      expect(reads).toBeLessThan(3200);
      expect(bytes).toBeLessThan(1600 * KIB);
    }
  });
});
