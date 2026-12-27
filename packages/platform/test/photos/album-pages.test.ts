import { ConvexClient } from "convex/browser";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { api, internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { inOrder } from "../../convex/core/lib/inOrder";
import { COVER_STEPS_MS } from "../../convex/photos/lending";
import { followLog, logMark, runFunction, usageSince } from "../admin";
import { member, sharedAdmin } from "../devices";
import type { Member } from "../devices";
import { allPages, rowsBetween } from "../pages";
import type { PageLoader } from "../pages";
import type { Session } from "../probe";
import { refusal, unique } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import type { CoreStack } from "../stack-env";
import {
  addPhotos,
  albumPage,
  idsOf,
  makeAlbum,
  makeLibrary,
  makeVault,
  putIn,
  shareAlbum,
} from "./seed";
import type { Photo, TimelinePage } from "./seed";

const stack = coreStackFromEnvFile();

const JULY = Date.UTC(2024, 6, 15);

const WAIT = { timeout: 30_000, interval: 50 };

type PhotoId = Id<"photos">;

type Tile = TimelinePage["page"][number];

const loader =
  (who: Session, albumId: Id<"photoAlbums">): PageLoader<Tile> =>
  (options) =>
    albumPage(who, albumId, options);

/** `count` photos a minute apart, named by their place in the order. */
const minutely = (count: number, from: number): ReadonlyArray<Photo> =>
  Array.from({ length: count }, (_, n) => ({ name: `p${n}`, takenAt: from + n * 60_000 }));

interface Mixed {
  readonly owner: Member;
  readonly viewer: Member;
  readonly albumId: Id<"photoAlbums">;
  readonly vaultId: Id<"photoVaults">;
  /** In a library that the owner of the album sees, and its viewer does not. */
  readonly hiddenIn: Id<"libraries">;
}

/** An album of someone with a vault and a library, that someone else looks at. */
const mixedAlbum = async (core: CoreStack, label: string): Promise<Mixed> => {
  const [owner, viewer] = await Promise.all([
    member(core, `${label}-owner`),
    member(core, `${label}-viewer`),
  ]);

  const [vaultId, hiddenIn, albumId] = await Promise.all([
    makeVault(core, owner.userId),
    makeLibrary(core, owner, `Hidden ${unique()}`),
    makeAlbum(owner),
  ]);

  await shareAlbum(owner, albumId, viewer);

  return { owner, viewer, albumId, vaultId, hiddenIn };
};

const coverOf = async ({ signedIn }: Session, albumId: Id<"photoAlbums">) =>
  (await signedIn.client.query(api.photos.albums.get, { albumId })).cover?.id ?? null;

const retake = (core: CoreStack, photoId: PhotoId, takenAt: number) =>
  runFunction(core, internal.photos.probe.retake, { photoId, takenAt }, Schema.Null);

describe.skipIf(stack === undefined)("an album's photos", { timeout: 180_000 }, () => {
  it("go oldest first, a page at a time, each once, whatever dates they share", async () => {
    if (stack === undefined) return;
    const { owner, albumId, vaultId, hiddenIn } = await mixedAlbum(stack, "order");

    const photoIds = [
      ...(await addPhotos(stack, vaultId, [
        ...minutely(5, JULY),
        { name: "before 1970", takenAt: -86_400_000 },
        { name: "same", takenAt: JULY + 60_000 },
      ])),
      ...(await addPhotos(stack, hiddenIn, minutely(5, JULY))),
    ];

    await putIn(owner, albumId, photoIds.toReversed());

    const pages = await allPages(loader(owner, albumId), 4);
    const shown = pages.flatMap((page) => page.page);
    const dates = shown.map((photo) => photo.takenAt);

    expect(pages.map((page) => page.page.length)).toEqual([4, 4, 4]);
    expect(dates).toEqual(dates.toSorted((one, other) => one - other));
    expect(shown.map((photo) => photo.id).toSorted()).toEqual(photoIds.toSorted());
    expect(await coverOf(owner, albumId)).toBe(shown.at(-1)?.id);
  });

  it("fill a viewer's pages past what they cannot see, and end without a word of it", async () => {
    if (stack === undefined) return;
    const { owner, viewer, albumId, vaultId, hiddenIn } = await mixedAlbum(stack, "hidden");

    // Eight shown, each with three hidden after it, and the newest of all hidden too.
    const shown = await addPhotos(
      stack,
      vaultId,
      Array.from({ length: 8 }, (_, n) => ({ name: `s${n}`, takenAt: JULY + n * 10 })),
    );

    const hidden = await addPhotos(
      stack,
      hiddenIn,
      Array.from({ length: 24 }, (_, n) => ({
        name: `h${n}`,
        takenAt: JULY + Math.floor(n / 3) * 10 + 1 + (n % 3),
      })),
    );

    await putIn(owner, albumId, [...hidden, ...shown]);

    const pages = await allPages(loader(viewer, albumId), 4);

    expect(pages.map(idsOf)).toEqual([shown.slice(0, 4), shown.slice(4)]);

    // Each page stops at a photo they see, as its cursor tells where it stopped.
    expect(
      pages.map((page) => page.continueCursor.startsWith(String(page.page.at(-1)?.takenAt))),
    ).toEqual([true, true]);

    expect(await coverOf(viewer, albumId)).toBe(shown.at(-1));
    expect(await coverOf(owner, albumId)).toBe(hidden.at(-1));
    expect(await albumPage(owner, albumId)).toMatchObject({ page: { length: 32 }, isDone: true });
  });

  it("go on past more hidden photos than one call looks at", async () => {
    if (stack === undefined) return;
    const { owner, viewer, albumId, vaultId, hiddenIn } = await mixedAlbum(stack, "run");
    const [first] = await addPhotos(stack, vaultId, [{ name: "first", takenAt: JULY - 1 }]);
    const [last] = await addPhotos(stack, vaultId, [{ name: "last", takenAt: JULY + 10_000 }]);

    if (first === undefined || last === undefined) throw new Error("no photos");

    const run = await addPhotos(
      stack,
      hiddenIn,
      Array.from({ length: 1050 }, (_, n) => ({ name: `h${n}`, takenAt: JULY + n })),
    );

    await putIn(owner, albumId, [first, last, ...run]);

    const pages = await allPages(loader(viewer, albumId), 10);

    // A page that shows a photo ends at it. Only one that shows none ends at a hidden one's date.
    expect(pages.map(idsOf)).toEqual([[first], [], [last]]);
    expect(pages[0]?.continueCursor).toMatch(new RegExp(`^${JULY - 1}\\|`, "u"));
    expect(await coverOf(viewer, albumId)).toBe(last);

    // An album whose newest 1,000 are all hidden has no cover for them, and says no more.
    await owner.signedIn.client.mutation(api.photos.albums.removePhotos, {
      albumId,
      photoIds: [last],
    });
    expect(await coverOf(viewer, albumId)).toBeNull();
  });

  it("stay whole when one arrives in a loaded page, and split a page that grew too long", async () => {
    if (stack === undefined) return;
    const { owner, viewer, albumId, vaultId } = await mixedAlbum(stack, "pinned");
    const before = await addPhotos(stack, vaultId, minutely(10, JULY));

    await putIn(owner, albumId, before);

    const load = loader(viewer, albumId);
    const first = await load({ numItems: 6, cursor: null });
    const again = await load({ numItems: 6, cursor: null, endCursor: first.continueCursor });

    expect(idsOf(first)).toEqual(before.slice(0, 6));
    expect(idsOf(again)).toEqual(idsOf(first));

    // At the moment of a photo already there, and enough inside the page to outgrow one call.
    const arrived = await addPhotos(stack, vaultId, [
      { name: "same moment", takenAt: JULY },
      ...Array.from({ length: 450 }, (_, n) => ({ name: `g${n}`, takenAt: JULY + 1 + n })),
    ]);

    await putIn(owner, albumId, arrived);

    const pinned = await load({ numItems: 6, cursor: null, endCursor: first.continueCursor });

    expect(pinned).toMatchObject({
      page: { length: 200 },
      pageStatus: "SplitRequired",
      continueCursor: first.continueCursor,
    });

    const seen = [
      ...(await rowsBetween(load, 6, null, first.continueCursor)),
      ...(await allPages(load, 6, first.continueCursor)).flatMap((page) => page.page),
    ].map((photo) => photo.id);

    expect(seen).toHaveLength(461);
    expect(new Set(seen)).toEqual(new Set([...before, ...arrived]));
  });

  it("follow a photo to its new date, in every album it is in, and the cover with it", async () => {
    if (stack === undefined) return;
    const { owner, albumId, vaultId } = await mixedAlbum(stack, "dates");
    const [a, b, c] = await addPhotos(stack, vaultId, minutely(3, JULY));

    if (a === undefined || b === undefined || c === undefined) throw new Error("no photos");

    const other = await makeAlbum(owner, [a, b]);

    await putIn(owner, albumId, [a, b, c]);
    expect(await coverOf(owner, albumId)).toBe(c);

    await retake(stack, a, JULY + 86_400_000);

    await expect
      .poll(
        async () => [
          idsOf(await albumPage(owner, albumId)),
          idsOf(await albumPage(owner, other)),
          await coverOf(owner, albumId),
        ],
        { timeout: 20_000, interval: 100 },
      )
      .toEqual([[b, c, a], [b, a], a]);
  });

  it("have a new cover when the newest one goes to the trash, and it again when it is back", async () => {
    if (stack === undefined) return;
    const { owner, viewer, albumId, vaultId } = await mixedAlbum(stack, "cover");
    const [older, newer] = await addPhotos(stack, vaultId, minutely(2, JULY));

    if (older === undefined || newer === undefined) throw new Error("no photos");

    await putIn(owner, albumId, [older, newer]);

    const { client } = owner.signedIn;

    await client.mutation(api.photos.assets.trash, { photoIds: [newer] });
    expect(await coverOf(viewer, albumId)).toBe(older);
    expect(await coverOf(owner, albumId)).toBe(older);
    await client.mutation(api.photos.assets.restore, { photoIds: [newer] });
    expect(await coverOf(viewer, albumId)).toBe(newer);
  });

  it("have the next newest as the cover, however long before the one that went", async () => {
    if (stack === undefined) return;
    const { owner, albumId, vaultId } = await mixedAlbum(stack, "steps");

    // One where each step of the search ends, one just past the last, and one years before.
    const ends = COVER_STEPS_MS.filter(Number.isFinite).map((step) => JULY - step);
    const oldest = Math.min(...ends);
    const dates = [JULY, ...ends, oldest - 1, Date.UTC(1950, 0, 1)];

    const photoIds = await addPhotos(
      stack,
      vaultId,
      dates.map((takenAt) => ({ name: String(takenAt), takenAt })),
    );

    await putIn(owner, albumId, photoIds);

    const covers = await inOrder(photoIds, async (photoId) => {
      const cover = await coverOf(owner, albumId);

      await owner.signedIn.client.mutation(api.photos.albums.removePhotos, {
        albumId,
        photoIds: [photoId],
      });

      return cover;
    });

    expect(covers).toEqual(photoIds);
    expect(await coverOf(owner, albumId)).toBeNull();
  });

  it("are not read again when the album is renamed or grows after them", async () => {
    if (stack === undefined) return;
    const { owner, viewer, albumId, vaultId } = await mixedAlbum(stack, "live");
    const [later, ...photoIds] = await addPhotos(stack, vaultId, minutely(31, JULY).toReversed());

    if (later === undefined) throw new Error("no photo");

    await putIn(owner, albumId, photoIds);

    const { client } = owner.signedIn;
    const watching = new ConvexClient(stack.url, { logger: false });

    watching.setAuth(async () => viewer.signedIn.token);

    try {
      const pages = await allPages(loader(viewer, albumId), 10);
      const loaded = new Set<number>();
      let shown: { readonly name: string; readonly coverId: string | undefined } | undefined;

      pages.forEach((page, n) => {
        const cursor = pages[n - 1]?.continueCursor ?? null;
        const end = page.isDone ? {} : { endCursor: page.continueCursor };

        watching.onUpdate(
          api.photos.albums.items,
          { albumId, paginationOpts: { numItems: 10, cursor, ...end } },
          () => loaded.add(n),
        );
      });
      watching.onUpdate(api.photos.albums.get, { albumId }, ({ name, cover }) => {
        shown = { name, coverId: cover?.id };
      });

      await expect.poll(() => [loaded.size, shown !== undefined], WAIT).toEqual([3, true]);

      /** The reads of the pages that ran again until the album showed what `change` made of it. */
      const rerun = async (change: () => Promise<null | void>, done: () => boolean) => {
        const mark = await logMark(stack);

        await change();
        // A change reaches a client's queries together, so its pages have run once the album shows it.
        await expect.poll(done, WAIT).toBe(true);
        await usageSince(stack, mark, api.photos.albums.get, 1);

        const log = followLog(stack, mark);

        await log.catchUp();

        return log.usage(api.photos.albums.items).length;
      };

      expect(
        await rerun(
          () => client.mutation(api.photos.albums.rename, { albumId, name: "Renamed" }),
          () => shown?.name === "Renamed",
        ),
      ).toBe(0);
      expect(
        await rerun(
          () => putIn(owner, albumId, [later]),
          () => shown?.coverId === later,
        ),
      ).toBe(1);
    } finally {
      await watching.close();
    }
  });

  it("refuse a cursor that is not one", async () => {
    if (stack === undefined) return;
    const owner = await sharedAdmin(stack);
    const albumId = await makeAlbum(owner);

    expect(await refusal(albumPage(owner, albumId, { numItems: 5, cursor: "nonsense" }))).toBe(
      "invalid_args",
    );
  });
});
