import { describe, expect, it } from "vitest";

import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { inOrder } from "../../convex/core/lib/inOrder";
import { deleteByHand, patchByHand } from "../admin";
import { member, sharedAdmin } from "../devices";
import type { Member } from "../devices";
import { guestOf } from "../guests";
import { movie, seedLibrary, share } from "../probe";
import type { Session } from "../probe";
import { failureOf, refusal, unique } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import type { CoreStack } from "../stack-env";
import {
  SEEDED,
  addPhotos,
  albumPage,
  everyRendition,
  heard,
  idsOf,
  keyFor,
  makeAlbum,
  makeLibrary,
  makeVault,
  putIn,
  shareAlbum,
  storedAlbum,
} from "./seed";
import type { AlbumPage } from "./seed";

const stack = coreStackFromEnvFile();

const JULY = Date.UTC(2024, 6, 15);

/** An album of `owner` that `adder` edits and `viewer` looks at, with one photo `adder` put in it. */
interface Lent {
  readonly core: CoreStack;
  readonly owner: Member;
  readonly adder: Member;
  readonly viewer: Member;
  readonly albumId: Id<"photoAlbums">;
  readonly photoId: Id<"photos">;
  /** The library it is in, null for one in the vault of `adder`. */
  readonly libraryId: Id<"libraries"> | null;
}

const as = ({ signedIn }: Session) => signedIn.client;

/** The people who own and look at each case's album; whoever adds its photo is new each time. */
const cast = new Map<string, Promise<readonly [owner: Member, viewer: Member]>>();

const castOf = (core: CoreStack) => {
  const made =
    cast.get(core.url) ?? Promise.all([member(core, "album-owner"), member(core, "album-viewer")]);

  cast.set(core.url, made);

  return made;
};

const lentFrom = async (core: CoreStack, source: "vault" | "library"): Promise<Lent> => {
  const [[owner, viewer], adder] = await Promise.all([castOf(core), member(core, "album-adder")]);

  const libraryId =
    source === "library" ? await makeLibrary(core, adder, `Lent ${unique()}`) : null;

  const place = libraryId ?? (await makeVault(core, adder.userId));
  const [photoId] = await addPhotos(core, place, [{ name: "beach.jpg", takenAt: JULY }]);

  if (photoId === undefined) throw new Error("the place took no photo");

  const albumId = await makeAlbum(owner);

  await shareAlbum(owner, albumId, adder, "collaborator");
  await shareAlbum(owner, albumId, viewer);
  await putIn(adder, albumId, [photoId]);

  return { core, owner, adder, viewer, albumId, photoId, libraryId };
};

/**
 * What `who` sees of the photo through each way there is: the album's page and cover, the cover in
 * the list of albums, its details, and its files as the media server asks.
 */
const seenBy = async ({ core, albumId, photoId }: Lent, who: Session) => {
  const { client } = who.signedIn;

  const [page, album, list, details, files] = await Promise.all([
    albumPage(who, albumId).catch((): Pick<AlbumPage, "page"> => ({ page: [] })),
    client.query(api.photos.albums.get, { albumId }).catch(() => null),
    client.query(api.photos.albums.list, { paginationOpts: { numItems: 50, cursor: null } }),
    client.query(api.photos.assets.get, { photoId, albumId }).catch(() => null),
    heard(core, who, everyRendition(photoId, SEEDED, albumId)),
  ]);

  return {
    items: idsOf(page).includes(photoId),
    cover: album?.cover?.id === photoId,
    listed: list.page.find(({ id }) => id === albumId)?.cover?.id === photoId,
    details: details?.seenIn ?? null,
    inAlbum: details !== null && (details.seenIn === "album" || details.inAlbum),
    lent: page.page.find(({ id }) => id === photoId)?.lent ?? null,
    files,
  };
};

type Seen = Awaited<ReturnType<typeof seenBy>>;

const NOT_SEEN: Seen = {
  items: false,
  cover: false,
  listed: false,
  details: null,
  inAlbum: false,
  lent: null,
  files: [null, null, null, null],
};

/** A photo lent by the album: its pictures, and not the file itself. */
const LENT: Seen = {
  items: true,
  cover: true,
  listed: true,
  details: "album",
  inAlbum: true,
  lent: true,
  files: ["made", "made", null, null],
};

/** A photo seen in its own place, whether or not it is in the album. */
const IN_PLACE: Seen = {
  ...LENT,
  details: "place",
  lent: false,
  files: ["made", "made", null, "original"],
};

const grantOf = async ({ core, albumId }: Lent, { userId }: Session) => {
  const found = (await storedAlbum(core, albumId)).grants.find((row) => row.principal === userId);

  if (found === undefined) throw new Error("no such grant");

  return found.id;
};

/** What `who` is told about whether the album lends photos of `adder`. */
const lends = ({ albumId }: Lent, who: Session, { userId }: Session) =>
  as(who).query(api.photos.albums.lends, { albumId, userId });

const suspendAdder = async ({ core, adder }: Lent): Promise<void> => {
  const { client } = (await sharedAdmin(core)).signedIn;

  await client.mutation(api.core.accounts.users.suspend, { userId: adder.userId });
};

/** Shares the library a photo is in with the album's viewer. */
const letViewerIn = async ({ adder, viewer, libraryId }: Lent): Promise<void> => {
  if (libraryId === null) throw new Error("this photo is in no library");

  await share(adder, libraryId, { kind: "user", userId: viewer.userId }, "view");
};

/** One thing that changes under a lent photo, written by hand where no command does it alone. */
interface Case {
  readonly when: string;
  readonly source: "vault" | "library";
  readonly change: (lent: Lent) => Promise<null> | Promise<void>;
  readonly seen: Readonly<Record<"owner" | "viewer", Seen>>;
}

const cases: ReadonlyArray<Case> = [
  {
    when: "a collaborator adds it from their vault",
    source: "vault",
    change: async () => null,
    seen: { owner: LENT, viewer: LENT },
  },
  {
    when: "its owner archives it",
    source: "vault",
    change: async ({ adder, photoId }) => {
      await adder.signedIn.client.mutation(api.photos.assets.archive, {
        photoIds: [photoId],
        archived: true,
      });
    },
    seen: { owner: LENT, viewer: LENT },
  },
  {
    when: "its owner moves it to the trash",
    source: "vault",
    change: async ({ adder, photoId }) => {
      await adder.signedIn.client.mutation(api.photos.assets.trash, { photoIds: [photoId] });
    },
    seen: { owner: NOT_SEEN, viewer: NOT_SEEN },
  },
  {
    when: "it is being purged",
    source: "vault",
    change: ({ core, photoId }) => patchByHand(core, "photos", [photoId], { shelf: "purging" }),
    seen: { owner: NOT_SEEN, viewer: NOT_SEEN },
  },
  {
    when: "its row is gone and its entry is not",
    source: "vault",
    change: ({ core, photoId }) => deleteByHand(core, "photos", [photoId]),
    seen: { owner: NOT_SEEN, viewer: NOT_SEEN },
  },
  {
    when: "the one who added it is not the one whose vault it is in",
    source: "vault",
    change: async ({ core, albumId, owner }) =>
      patchByHand(
        core,
        "photoAlbumItems",
        (await storedAlbum(core, albumId)).first.map(({ id }) => id),
        { addedBy: owner.userId },
      ),
    seen: { owner: NOT_SEEN, viewer: NOT_SEEN },
  },
  {
    when: "the one who added it is suspended",
    source: "vault",
    change: suspendAdder,
    seen: { owner: NOT_SEEN, viewer: NOT_SEEN },
  },
  {
    when: "the one who added it may only look at the album now",
    source: "vault",
    change: async (lent) =>
      patchByHand(lent.core, "grants", [await grantOf(lent, lent.adder)], { level: "view" }),
    seen: { owner: NOT_SEEN, viewer: NOT_SEEN },
  },
  {
    when: "the one who added it has no part in the album any more",
    source: "vault",
    change: async (lent) => deleteByHand(lent.core, "grants", [await grantOf(lent, lent.adder)]),
    seen: { owner: NOT_SEEN, viewer: NOT_SEEN },
  },
  {
    when: "the album stops being shared with the viewer",
    source: "vault",
    change: ({ owner, viewer, albumId }) =>
      owner.signedIn.client.mutation(api.photos.albums.unshare, {
        albumId,
        principal: { kind: "user", userId: viewer.userId },
      }),
    seen: { owner: LENT, viewer: NOT_SEEN },
  },
  {
    when: "it is in a library neither of them sees",
    source: "library",
    change: async () => null,
    seen: { owner: NOT_SEEN, viewer: NOT_SEEN },
  },
  {
    when: "it is in a library the viewer sees",
    source: "library",
    change: letViewerIn,
    seen: { owner: NOT_SEEN, viewer: IN_PLACE },
  },
  {
    when: "it is in a library the viewer sees, and the one who added it is suspended",
    source: "library",
    change: async (lent) => {
      await letViewerIn(lent);
      await suspendAdder(lent);
    },
    seen: { owner: NOT_SEEN, viewer: IN_PLACE },
  },
];

describe.skipIf(stack === undefined)("a photo in an album", { timeout: 120_000 }, () => {
  it.each(cases)("shows alike everywhere when $when", async ({ source, change, seen }) => {
    if (stack === undefined) return;
    const lent = await lentFrom(stack, source);

    await change(lent);

    expect({
      owner: await seenBy(lent, lent.owner),
      viewer: await seenBy(lent, lent.viewer),
    }).toEqual(seen);

    // An outsider learns nothing, and an admin is one.
    expect(await seenBy(lent, await sharedAdmin(stack))).toEqual(NOT_SEEN);
  });

  it("is hidden from whoever added it once the album lends it no more, but not in their vault", async () => {
    if (stack === undefined) return;
    const lent = await lentFrom(stack, "vault");
    const { adder } = lent;

    expect(await seenBy(lent, adder)).toEqual(IN_PLACE);

    await patchByHand(stack, "grants", [await grantOf(lent, adder)], { level: "view" });

    expect(await seenBy(lent, adder)).toEqual({
      ...NOT_SEEN,
      details: "place",
      files: IN_PLACE.files,
    });
  });

  it("tells the album's owner alone whose own photos would leave with them", async () => {
    if (stack === undefined) return;

    const [lent, listed] = await Promise.all([
      lentFrom(stack, "vault"),
      lentFrom(stack, "library"),
    ]);

    expect(await lends(lent, lent.owner, lent.adder)).toEqual({ lends: true });
    expect(await lends(lent, lent.owner, lent.viewer)).toEqual({ lends: false });
    expect(await lends(listed, listed.owner, listed.adder)).toEqual({ lends: false });
    expect(await refusal(lends(lent, lent.adder, lent.adder))).toBe("forbidden");
    expect(await refusal(lends(lent, listed.adder, lent.adder))).toBe("not_found");
  });

  it("shows no picture to a key that may not read photos", async () => {
    if (stack === undefined) return;
    const lent = await lentFrom(stack, "vault");
    const files = everyRendition(lent.photoId, SEEDED, lent.albumId);

    const heardWith = async (scope: "photos:read" | "music:read") => {
      const { client } = await keyFor(stack, lent.viewer, [scope]);

      return heard(stack, await client.query(api.core.auth.sessions.current, {}), files);
    };

    expect(await heardWith("photos:read")).toEqual(LENT.files);
    expect(await heardWith("music:read")).toEqual(NOT_SEEN.files);
  });

  it("is lent by each album alone, also when one call asks about two", async () => {
    if (stack === undefined) return;
    const lent = await lentFrom(stack, "vault");
    const { owner, adder, viewer, albumId, photoId } = lent;
    const other = await makeAlbum(owner);

    await shareAlbum(owner, other, adder, "collaborator");
    await shareAlbum(owner, other, viewer);
    await putIn(adder, other, [photoId]);

    // By hand, so that the entry stays: the adder may edit the first album and not this one.
    await patchByHand(stack, "grants", [await grantOf({ ...lent, albumId: other }, adder)], {
      level: "view",
    });

    const inFirst = everyRendition(photoId, SEEDED, albumId);
    const inOther = everyRendition(photoId, SEEDED, other);

    expect(await heard(stack, viewer, [...inFirst, ...inOther])).toEqual([
      ...LENT.files,
      ...NOT_SEEN.files,
    ]);
    expect(await heard(stack, viewer, [...inOther, ...inFirst])).toEqual([
      ...NOT_SEEN.files,
      ...LENT.files,
    ]);
  });

  it("opens only with the album that lends it", async () => {
    if (stack === undefined) return;
    const { viewer, owner, photoId, albumId } = await lentFrom(stack, "vault");
    const other = await makeAlbum(viewer);
    const { client } = viewer.signedIn;
    const [thumb] = everyRendition(photoId, SEEDED, albumId);

    if (thumb === undefined) throw new Error("no rendition");

    expect(
      await heard(stack, viewer, [
        thumb,
        { ...thumb, albumId: null },
        { ...thumb, albumId: other },
        { ...thumb, albumId: "not-an-id" },
        { ...thumb, albumId: photoId },
        { ...thumb, version: "older" },
      ]),
    ).toEqual(["made", null, null, null, null, null]);

    expect(await refusal(client.query(api.photos.assets.get, { photoId }))).toBe("not_found");
    expect(await refusal(client.query(api.photos.assets.get, { photoId, albumId: other }))).toBe(
      "not_found",
    );

    await owner.signedIn.client.mutation(api.photos.albums.remove, { albumId });
    expect(await heard(stack, viewer, [thumb])).toEqual([null]);
  });

  it("says of a photo that it is in one's own vault to its owner alone", async () => {
    if (stack === undefined) return;
    const { owner, adder, viewer, photoId, albumId } = await lentFrom(stack, "vault");

    const said = async (who: Session) => {
      const { client } = who.signedIn;

      const [page, album, details] = await Promise.all([
        albumPage(who, albumId),
        client.query(api.photos.albums.get, { albumId }),
        client.query(api.photos.assets.get, { photoId, albumId }),
      ]);

      return [...page.page, album.cover, details].map((tile) => tile?.inVault);
    };

    expect(await said(adder)).toEqual([true, true, true]);
    expect(await said(owner)).toEqual([false, false, false]);
    expect(await said(viewer)).toEqual([false, false, false]);
  });

  it("shows whoever it is lent to its pictures and date, and nothing its file says", async () => {
    if (stack === undefined) return;
    const { viewer, adder, photoId, albumId } = await lentFrom(stack, "vault");

    await patchByHand(stack, "photos", [photoId], { kind: "video", play: "ready" });

    const details = await viewer.signedIn.client.query(api.photos.assets.get, { photoId, albumId });

    expect(Object.keys(details).toSorted()).toEqual([
      "addedBy",
      "blur",
      "clip",
      "durationMs",
      "favorite",
      "height",
      "id",
      "inVault",
      "kind",
      "live",
      "seals",
      "seenIn",
      "state",
      "takenAt",
      "tie",
      "version",
      "width",
    ]);
    expect(details).toMatchObject({
      seenIn: "album",
      inVault: false,
      addedBy: { id: adder.userId, name: adder.username },
      takenAt: JULY,
      seals: { original: null },
    });
    expect(details.seals.play).not.toBeNull();
    expect(await heard(stack, viewer, everyRendition(photoId, SEEDED, albumId))).toEqual([
      "made",
      "made",
      "made",
      null,
    ]);

    // Nothing of the album tells what the file is called or holds either.
    const told = JSON.stringify([
      details,
      await albumPage(viewer, albumId),
      await viewer.signedIn.client.query(api.photos.albums.get, { albumId }),
    ]);

    expect(told).not.toMatch(/beach|Seed Phone|40\.4168/u);
  });

  it("is not theirs to change, favor, or pass on", async () => {
    if (stack === undefined) return;
    const { owner, viewer, photoId, albumId } = await lentFrom(stack, "vault");
    const photoIds = [photoId];

    const attempts = async (who: Session) => {
      const { client } = who.signedIn;
      const own = await makeAlbum(who);

      return Promise.all(
        [
          client.mutation(api.photos.assets.archive, { photoIds, archived: true }),
          client.mutation(api.photos.assets.trash, { photoIds }),
          client.mutation(api.photos.assets.restore, { photoIds }),
          client.mutation(api.photos.assets.favorite, { photoIds, favorite: true }),
          client.mutation(api.photos.albums.addPhotos, { albumId: own, photoIds }),
        ].map(refusal),
      );
    };

    const refused = Array.from({ length: 5 }, () => "not_found");

    expect(await attempts(owner)).toEqual(refused);
    expect(await attempts(viewer)).toEqual(refused);

    // Not even back into the album it is lent by, once it was taken out.
    const takeOut = () =>
      owner.signedIn.client.mutation(api.photos.albums.removePhotos, { albumId, photoIds });

    expect(await takeOut()).toEqual(photoIds);
    expect(await takeOut()).toEqual([]);
    expect(
      await refusal(
        owner.signedIn.client.mutation(api.photos.albums.addPhotos, { albumId, photoIds }),
      ),
    ).toBe("not_found");
    expect((await storedAlbum(stack, albumId)).entries).toBe(0);
  });

  it("goes in only when it is ready, on a shelf, and somewhere the caller sees", async () => {
    if (stack === undefined) return;
    const { adder, albumId, photoId } = await lentFrom(stack, "vault");
    const vaultId = await makeVault(stack, adder.userId);

    const [good = photoId, trashed = photoId, unread = photoId] = await addPhotos(stack, vaultId, [
      { name: "good", takenAt: JULY },
      { name: "trashed", takenAt: JULY },
      { name: "unread", takenAt: JULY, state: "processing" },
    ]);

    const { client } = adder.signedIn;

    await client.mutation(api.photos.assets.trash, { photoIds: [trashed] });

    const add = (photoIds: ReadonlyArray<Id<"photos">>) =>
      client.mutation(api.photos.albums.addPhotos, { albumId, photoIds: [...photoIds] });

    expect(await refusal(add([good, trashed]))).toBe("conflict");
    expect(await refusal(add([good, unread]))).toBe("conflict");
    expect(await refusal(add([good, good]))).toBe("invalid_args");
    expect(await refusal(add([]))).toBe("invalid_args");
    expect(await storedAlbum(stack, albumId)).toMatchObject({ count: 1, entries: 1 });
    expect(await add([photoId, good])).toEqual([good]);
    expect(await add([photoId, good])).toEqual([]);
    expect(await storedAlbum(stack, albumId)).toMatchObject({ count: 2, entries: 2 });
  });
});

describe.skipIf(stack === undefined)("an album", { timeout: 120_000 }, () => {
  it("shows its count to whoever may edit it, and to a viewer not even that there is one", async () => {
    if (stack === undefined) return;
    const lent = await lentFrom(stack, "library");
    const { owner, adder, viewer, albumId } = lent;
    const vaultId = await makeVault(stack, adder.userId);

    await putIn(adder, albumId, await addPhotos(stack, vaultId, [{ name: "b", takenAt: JULY }]));

    const shownTo = async (who: Session) => {
      const { client } = who.signedIn;
      const one = await client.query(api.photos.albums.get, { albumId });

      const { page } = await client.query(api.photos.albums.list, {
        paginationOpts: { numItems: 50, cursor: null },
      });

      expect(page.find(({ id }) => id === albumId)).toEqual(one);

      return {
        access: one.access,
        count: one.count,
        items: (await albumPage(who, albumId)).page.length,
      };
    };

    // The owner sees one of the two photos, and that there are two; the viewer sees one alone.
    expect(await shownTo(owner)).toEqual({ access: "owner", count: 2, items: 1 });
    expect(await shownTo(adder)).toEqual({ access: "collaborator", count: 2, items: 2 });
    expect(await shownTo(viewer)).toEqual({ access: "viewer", count: null, items: 1 });
  });

  it("is made, renamed, shared, left, and deleted by the people who may", async () => {
    if (stack === undefined) return;

    const [[owner, viewer], other] = await Promise.all([
      castOf(stack),
      member(stack, "album-other"),
    ]);

    expect(await refusal(as(owner).mutation(api.photos.albums.create, { name: "  " }))).toBe(
      "invalid_args",
    );
    expect(
      await refusal(as(owner).mutation(api.photos.albums.create, { name: "x".repeat(121) })),
    ).toBe("invalid_args");

    const albumId = await makeAlbum(owner, [], " Summer ");
    const get = (who: Session) => as(who).query(api.photos.albums.get, { albumId });

    expect(await get(owner)).toMatchObject({
      name: "Summer",
      owner: { id: owner.userId, name: owner.username },
      access: "owner",
      visibility: "private",
      sharedWithPeople: false,
      count: 0,
      cover: null,
    });
    expect(await refusal(get(viewer))).toBe("not_found");

    await shareAlbum(owner, albumId, viewer);
    await shareAlbum(owner, albumId, other, "collaborator");
    expect(await get(owner)).toMatchObject({ visibility: "private", sharedWithPeople: true });

    // Neither a viewer nor a collaborator may do what is the owner's.
    const owners = (who: Session) =>
      Promise.all(
        [
          as(who).mutation(api.photos.albums.rename, { albumId, name: "Mine" }),
          as(who).mutation(api.photos.albums.remove, { albumId }),
          as(who).mutation(api.photos.albums.share, { albumId, principal: { kind: "household" } }),
          as(who).mutation(api.photos.albums.unshare, { albumId }),
          as(who).mutation(api.photos.albums.unshare, {
            albumId,
            principal: { kind: "user", userId: owner.userId },
          }),
        ].map(refusal),
      );

    const forbidden = Array.from({ length: 5 }, () => "forbidden");

    expect(await owners(viewer)).toEqual(forbidden);
    expect(await owners(other)).toEqual(forbidden);

    const own = {
      albumId,
      photoIds: [
        ...(await addPhotos(stack, await makeVault(stack, viewer.userId), [
          { name: "own", takenAt: JULY },
        ])),
      ],
    };

    expect(await refusal(as(viewer).mutation(api.photos.albums.addPhotos, own))).toBe("forbidden");
    expect(await refusal(as(viewer).mutation(api.photos.albums.removePhotos, own))).toBe(
      "forbidden",
    );
    expect(await storedAlbum(stack, albumId)).toMatchObject({ count: 0, entries: 0 });

    const rename = (name: string) =>
      as(owner).mutation(api.photos.albums.rename, { albumId, name });

    expect(
      await inOrder(["", "  ", "x".repeat(121), "two\nlines"], (n) => refusal(rename(n))),
    ).toEqual(["invalid_args", "invalid_args", "invalid_args", "invalid_args"]);
    expect(await get(owner)).toMatchObject({ name: "Summer" });
    await rename(` ${"x".repeat(120)} `);
    expect(await get(owner)).toMatchObject({ name: "x".repeat(120) });
    await rename("  Autumn ");
    expect(await get(viewer)).toMatchObject({ name: "Autumn", access: "viewer" });

    // Sharing again without a role changes none, and a role changes it.
    const again = { kind: "user" as const, userId: other.userId };

    await as(owner).mutation(api.photos.albums.share, { albumId, principal: again });
    expect(await get(other)).toMatchObject({ access: "collaborator" });
    await shareAlbum(owner, albumId, other, "viewer");
    expect(await get(other)).toMatchObject({ access: "viewer" });

    // The household only looks, whatever is asked for.
    expect(
      await failureOf(
        as(owner).mutation(api.core.permissions.grants.set, {
          resource: { type: "photoAlbum", id: albumId },
          principal: { kind: "household" },
          level: "edit",
        }),
      ),
    ).toEqual({
      code: "invalid_args",
      message: "A photo album gives a household only view",
    });

    const leave = (who: Session) =>
      as(who).mutation(api.photos.albums.unshare, {
        albumId,
        principal: { kind: "user", userId: who.userId },
      });

    await leave(viewer);
    expect(await refusal(get(viewer))).toBe("not_found");

    await shareAlbum(owner, albumId, "household");
    expect(await get(viewer)).toMatchObject({ visibility: "shared", access: "viewer" });
    // No share by name to leave, and an owner cannot leave.
    expect(await refusal(leave(viewer))).toBe("not_found");
    expect(await failureOf(leave(owner))).toEqual({
      code: "conflict",
      message: "You own this album; delete it or stop sharing it",
    });

    await as(owner).mutation(api.photos.albums.unshare, { albumId });
    expect(await get(owner)).toMatchObject({ visibility: "private", sharedWithPeople: false });
    expect(await refusal(get(other))).toBe("not_found");

    await as(owner).mutation(api.photos.albums.remove, { albumId });
    expect(await failureOf(get(owner))).toEqual({
      code: "not_found",
      message: "No such photo album",
    });
  });

  it("takes a selection of 1 to 200 different photos, and is new whenever it changes", async () => {
    if (stack === undefined) return;
    const owner = await member(stack, "album-picker");

    const photoIds = await addPhotos(
      stack,
      await makeVault(stack, owner.userId),
      Array.from({ length: 201 }, (_, n) => ({ name: `${n}`, takenAt: JULY + n })),
    );

    const [one, two] = photoIds;

    if (one === undefined || two === undefined) throw new Error("no photos");

    const albumId = await makeAlbum(owner, [one]);

    const updated = async () =>
      (await as(owner).query(api.photos.albums.get, { albumId })).updatedAt;

    await inOrder(["addPhotos", "removePhotos"] as const, async (change) => {
      const send = (ids: ReadonlyArray<Id<"photos">>) =>
        as(owner).mutation(api.photos.albums[change], { albumId, photoIds: [...ids] });

      const refused = await inOrder([[], [two, two], photoIds], async (ids) => refusal(send(ids)));

      expect(refused).toEqual(["invalid_args", "invalid_args", "invalid_args"]);

      const before = await updated();

      await send([two]);
      expect(await updated()).toBeGreaterThan(before);
    });

    const { userId } = await member(stack, "album-picked");
    const { share: shareWith, unshare } = api.photos.albums;
    const person = { albumId, principal: { kind: "user" as const, userId } };
    const everyone = { albumId, principal: { kind: "household" as const } };

    await inOrder(
      [
        () => as(owner).mutation(shareWith, person),
        () => as(owner).mutation(shareWith, everyone),
        () => as(owner).mutation(unshare, person),
        () => as(owner).mutation(unshare, everyone),
        () => as(owner).mutation(unshare, { albumId }),
      ],
      async (change) => {
        const before = await updated();

        await change();
        expect(await updated()).toBeGreaterThan(before);
      },
    );
  });

  it("holds up to 10,000 photos, and takes none of a selection that is one too many", async () => {
    if (stack === undefined) return;
    const owner = await member(stack, "album-filler");

    const [last, over] = await addPhotos(stack, await makeVault(stack, owner.userId), [
      { name: "last", takenAt: JULY },
      { name: "over", takenAt: JULY },
    ]);

    if (last === undefined || over === undefined) throw new Error("no photos");

    const albumId = await makeAlbum(owner);
    const { detailsId } = await storedAlbum(stack, albumId);

    if (detailsId === null) throw new Error("no details");

    await patchByHand(stack, "photoAlbumDetails", [detailsId], { count: 9999 });
    expect(await refusal(putIn(owner, albumId, [last, over]))).toBe("conflict");
    expect(await storedAlbum(stack, albumId)).toMatchObject({ count: 9999, entries: 0 });
    await putIn(owner, albumId, [last]);
    expect(await refusal(putIn(owner, albumId, [over]))).toBe("conflict");
    expect(await storedAlbum(stack, albumId)).toMatchObject({ count: 10_000, entries: 1 });
  });

  it("shared with everyone shows a kid what it lends, and only the libraries they are allowed", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const lent = await lentFrom(stack, "vault");
    const { owner, adder, albumId, photoId } = lent;
    const kid = await member(stack, "album-kid");

    const [allowed, hidden] = await Promise.all([
      makeLibrary(stack, admin, `Allowed ${unique()}`),
      makeLibrary(stack, admin, `Hidden ${unique()}`),
    ]);

    await Promise.all(
      [allowed, hidden].flatMap((libraryId) =>
        [kid, adder].map(async ({ userId }) =>
          share(admin, libraryId, { kind: "user", userId }, "view"),
        ),
      ),
    );

    await admin.signedIn.client.mutation(api.core.restrictions.set, {
      userId: kid.userId,
      restrictions: {
        maxMovieAge: 7,
        hideUnrated: true,
        hideExplicitMusic: true,
        libraries: [allowed],
      },
    });

    const [a = photoId] = await addPhotos(stack, allowed, [{ name: "a", takenAt: JULY + 1 }]);
    const [b = photoId] = await addPhotos(stack, hidden, [{ name: "b", takenAt: JULY + 2 }]);

    await putIn(adder, albumId, [a, b]);
    expect(await refusal(albumPage(kid, albumId))).toBe("not_found");

    await shareAlbum(owner, albumId, "household");
    expect(idsOf(await albumPage(kid, albumId))).toEqual([photoId, a]);

    const { client } = kid.signedIn;

    expect((await client.query(api.photos.albums.get, { albumId })).cover?.id).toBe(a);
    expect((await client.query(api.photos.assets.get, { photoId, albumId })).seenIn).toBe("album");
    expect(await refusal(client.query(api.photos.assets.get, { photoId: b, albumId }))).toBe(
      "not_found",
    );
  });

  it("opens to no guest and no suspended person, shared with everyone or not", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const lent = await lentFrom(stack, "vault");
    const { owner, adder, albumId, photoId } = lent;

    await shareAlbum(owner, albumId, "household");

    const films = await seedLibrary(stack, owner, {
      name: `Films ${unique()}`,
      kind: "movies",
      items: [movie("Shared film", 7)],
    });

    const [titleId] = films.itemIds;

    if (titleId === undefined) throw new Error("seed made no title");

    await admin.signedIn.client.mutation(api.core.guests.allow, {
      userId: owner.userId,
      allowed: true,
    });

    const guest = await guestOf(stack, owner, {
      domain: "movies",
      ref: { type: "title", id: titleId },
    });

    const files = everyRendition(photoId, SEEDED, albumId);
    const nothing = files.map(() => null);

    expect(await heard(stack, guest, files)).toEqual(nothing);
    expect(await refusal(albumPage(guest, albumId))).toBe("forbidden");

    await admin.signedIn.client.mutation(api.core.accounts.users.suspend, {
      userId: adder.userId,
    });
    expect(await heard(stack, adder, files)).toEqual(nothing);
  });

  it("is an agent's to fill with a key, and not to share", async () => {
    if (stack === undefined) return;
    const { owner, viewer, albumId, photoId } = await lentFrom(stack, "vault");

    const [reads, edits] = await Promise.all([
      keyFor(stack, owner, ["photos:read"]),
      keyFor(stack, owner, ["photos:read", "photos:edit"]),
    ]);

    const principal = { kind: "user" as const, userId: viewer.userId };

    expect((await reads.client.query(api.photos.albums.get, { albumId })).cover?.id).toBe(photoId);
    expect(await refusal(reads.client.mutation(api.photos.albums.create, { name: "No" }))).toBe(
      "forbidden",
    );

    const { albumId: made } = await edits.client.mutation(api.photos.albums.create, {
      name: "By an agent",
    });

    await edits.client.mutation(api.photos.albums.rename, { albumId: made, name: "Still theirs" });

    const { message } = await failureOf(
      edits.client.mutation(api.photos.albums.share, { albumId: made, principal }),
    );

    expect(message).toMatch(/API key/iu);
    expect(
      await refusal(edits.client.mutation(api.photos.albums.share, { albumId: made, principal })),
    ).toBe("forbidden");
    await edits.client.mutation(api.photos.albums.unshare, { albumId, principal });
    expect(await refusal(albumPage(viewer, albumId))).toBe("not_found");
    await edits.client.mutation(api.photos.albums.remove, { albumId: made });
  });
});
