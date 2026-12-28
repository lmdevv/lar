import { serverFunctions } from "@lar-media/contracts/server-functions";
import { Schema } from "effect";
import { afterAll, describe, expect, it } from "vitest";

import { api, internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { inOrder } from "../../convex/core/lib/inOrder";
import { logMark, patchByHand, runFunction, usageSince } from "../admin";
import { retrying } from "../core/jobs/driver";
import { makeTree, removeTree } from "../core/libraries/files";
import { claimScanOf, scanCalls } from "../core/libraries/scanner";
import { member, sharedAdmin } from "../devices";
import type { Member } from "../devices";
import { share } from "../probe";
import type { Session } from "../probe";
import { runServer } from "../service";
import { refusal, unique } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import type { CoreStack } from "../stack-env";
import {
  addPhotos,
  albumPage,
  dropFrom,
  filesOf,
  heard,
  idsOf,
  leftOf,
  makeAlbum,
  makeLibrary,
  makeVault,
  readAs,
  removeAccount,
  shareAlbum,
  storedAlbum,
  tallyOf,
  timelinePage,
} from "./seed";
import type { Photo, PlaceId } from "./seed";
import { begin, committed, foundAt, giveUpStarted, hashNow, start } from "./uploading";
import { claimReading, commit, finish, ready, storedOf } from "./worker";

/** The two files of a Live Photo as one photo, in the calls that people and the server make. */

const stack = coreStackFromEnvFile();

const JULY = Date.UTC(2024, 6, 14, 12);

const roots: Array<string> = [];

/** The stack, which every test here runs with. */
const running = (): CoreStack => {
  if (stack === undefined) throw new Error("This suite runs only with a stack");

  return stack;
};

afterAll(async () => {
  await Promise.all(roots.map(removeTree));

  if (stack !== undefined) await giveUpStarted(stack);
});

const never = (): never => {
  throw new Error("The test's own photo is missing");
};

const still = (name: string, liveId?: string): Photo => {
  const photo = { name, takenAt: JULY, sha256: `${name} ${unique()}` };

  return liveId === undefined ? photo : { ...photo, liveId };
};

const clip = (name: string, liveId?: string): Photo => ({
  ...still(name, liveId),
  kind: "video",
});

/** A file that is smaller the larger `n` is. */
const sized = (photo: Photo, n: number): Photo => ({
  ...photo,
  size: { width: 4000 - 100 * n, height: 3000 },
});

/** Adds the two files of a Live Photo that were read, and answers the photo and its clip. */
const pairIn = async (core: CoreStack, place: PlaceId, liveId: string = unique()) => {
  const [photo = never(), film = never()] = await addPhotos(core, place, [
    still(`${liveId}.heic`, liveId),
    clip(`${liveId}.mov`, liveId),
  ]);

  return { photo, film };
};

/** A person with an empty vault. */
const keeper = async (core: CoreStack) => {
  const who = await member(core, "live");

  return { who, vaultId: await makeVault(core, who.userId) };
};

const get = ({ signedIn }: Session, photoId: Id<"photos">, albumId?: Id<"photoAlbums">) =>
  signedIn.client.query(
    api.photos.assets.get,
    albumId === undefined ? { photoId } : { photoId, albumId },
  );

const two = (n: number): string => String(n).padStart(2, "0");

const PhotoIds = Schema.Array(Schema.String);

/** Adds files to a vault as finished uploads that wait for one job each. */
const waiting = async (core: CoreStack, vaultId: Id<"photoVaults">, name: string) => {
  await runFunction(core, internal.photos.probe.upload, { vaultId, names: [name] }, PhotoIds);

  const file = (await filesOf(core, vaultId)).find((one) => one.name === name) ?? never();

  return file.id;
};

const trashed = async (core: CoreStack, place: PlaceId, id: Id<"photos">) =>
  (await filesOf(core, place)).find((file) => file.id === id)?.trashedAt ?? never();

/** Holds that a place's counts are right, and answers each file's shelf by its name. */
const shelves = async (core: CoreStack, place: PlaceId) => {
  const [files, { kept, counted }] = await Promise.all([
    filesOf(core, place),
    tallyOf(core, place),
  ]);

  expect(kept).toEqual(counted);

  return Object.fromEntries(files.map(({ name, shelf }) => [name, shelf]));
};

/** Reads a file as the media server does, once its job is claimed. */
const readWith = async (
  core: CoreStack,
  { lease }: Awaited<ReturnType<typeof claimReading>>,
  photoId: Id<"photos">,
  reading: ReturnType<typeof ready>,
) => {
  await commit(core, lease, photoId, reading);
  await finish(core, lease);
};

/** The documents that a full page of a person's timeline reads. */
const readsOf = async (person: Member) => {
  const mark = await logMark(running());
  const { page } = await timelinePage(person.signedIn);

  expect(page).toHaveLength(200);

  const [usage = never()] = await usageSince(running(), mark, api.photos.timeline.page, 1);

  return usage.reads;
};

/** A photo library of `count` folders under a scan, whose files are named from its first one. */
const scanning = async (core: CoreStack, count = 1) => {
  const admin = await sharedAdmin(core);
  const folders = await Promise.all(Array.from({ length: count }, () => makeTree(["unused.txt"])));
  const [folder = never()] = folders;

  roots.push(...folders);

  const { libraryId } = await admin.signedIn.client.mutation(api.core.libraries.create, {
    name: `Live ${unique()}`,
    kind: "photos",
    folders,
  });

  const calls = scanCalls(core, `photos-${unique()}`);
  const lease = await claimScanOf(calls, "photos", libraryId);

  expect(await calls.claimOwn(lease, "photos")).toBe("held");

  const upsert = (names: ReadonlyArray<string>, mtimeMs = JULY) =>
    retrying(() =>
      runServer(
        core,
        api.photos.scanner.upsert,
        {
          lease,
          files: names.map((name) => ({ path: `${folder}/${name}`, bytes: 1000, mtimeMs })),
          reread: false,
        },
        serverFunctions.photosUpsert.result,
      ),
    );

  const lose = (names: ReadonlyArray<string>) =>
    retrying(() =>
      runServer(
        core,
        api.photos.scanner.missing,
        { lease, paths: names.map((name) => `${folder}/${name}`) },
        serverFunctions.photosMissing.result,
      ),
    );

  return { admin, libraryId, upsert, lose, end: () => calls.finish(lease) };
};

/** Takes the files of folders that a library let go of out of it, and answers how many calls it took. */
const purge = async (core: CoreStack, libraryId: Id<"libraries">): Promise<number> => {
  const from = async (cursor: string | null, calls: number): Promise<number> => {
    const next = await runFunction(
      core,
      internal.photos.probe.purgePage,
      { libraryId, cursor },
      Schema.Struct({ cursor: Schema.NullOr(Schema.String), more: Schema.Boolean }),
    );

    // A purge that goes on for ever has no end to wait for.
    expect(calls).toBeLessThan(20);

    return next.more ? from(next.cursor, calls + 1) : calls;
  };

  return from(null, 1);
};

/** Has the files `ids` of a library be in a folder that it let go of. */
const letGo = (core: CoreStack, ids: ReadonlyArray<Id<"photos">>) =>
  patchByHand(core, "photos", ids, {
    source: { kind: "file", path: `/elsewhere/${unique()}.jpg`, mtimeMs: 0 },
  });

/** Each still of a place that has a clip, with it, by their names. */
const clipsIn = async (core: CoreStack, place: PlaceId) =>
  Object.fromEntries(
    (await filesOf(core, place)).flatMap((file, _, all) =>
      file.clip === null
        ? []
        : [[file.name, all.find(({ id }) => id === file.clip)?.name] as const],
    ),
  );

const isFavorite = async (who: Session, photoId: Id<"photos">): Promise<boolean> =>
  (await get(who, photoId)).favorite;

describe.skipIf(stack === undefined)("a Live Photo", { timeout: 120_000 }, () => {
  it("is one photo whichever file is read first, also when both are read at once", async () => {
    if (stack === undefined) return;
    const { who, vaultId } = await keeper(stack);

    await inOrder(["still first", "clip first", "at once"], async (order) => {
      const liveId = unique();

      const [photo, film] = [
        await waiting(running(), vaultId, `${order}.jpg`),
        await waiting(running(), vaultId, `${order}.mov`),
      ];

      const [ofPhoto, ofFilm] = [
        await claimReading(running(), photo),
        await claimReading(running(), film),
      ];

      const readPhoto = () => readWith(running(), ofPhoto, photo, ready(JULY, "image", liveId));
      const readFilm = () => readWith(running(), ofFilm, film, ready(JULY, "video", liveId));

      if (order === "at once") {
        await Promise.all([readPhoto(), readFilm()]);
      } else {
        const [first, second] =
          order === "still first" ? [readPhoto, readFilm] : [readFilm, readPhoto];

        await first();
        // Until the other is read, each is a photo or video of its own.
        expect(await shelves(running(), vaultId)).toMatchObject({
          [`${order}.jpg`]: "timeline",
          [`${order}.mov`]: "timeline",
        });
        await second();
      }

      expect(await shelves(running(), vaultId)).toMatchObject({
        [`${order}.jpg`]: "timeline",
        [`${order}.mov`]: "clip",
      });
      expect(await get(who, photo)).toMatchObject({ live: true, clip: { id: film } });
    });

    const { page } = await timelinePage(who.signedIn);

    expect(page.map(({ kind, live }) => ({ kind, live }))).toEqual(
      page.map(() => ({ kind: "image", live: true })),
    );
    expect(page).toHaveLength(3);
  });

  it("joins no files of two places, nor any whose id is another's or none", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const [one, other] = [await keeper(stack), await keeper(stack)];
    const libraryId = await makeLibrary(stack, admin, `Live ${unique()}`);
    const liveId = unique();
    // Longer than an id is, so it is none, and not another one that is cut.
    const long = "1".repeat(201);

    await addPhotos(stack, one.vaultId, [still("a.heic", liveId), clip("b.mov"), still("c.heic")]);
    await addPhotos(stack, one.vaultId, [still("d.heic", long), clip("d.mov", long)]);
    await addPhotos(stack, other.vaultId, [clip("a.mov", liveId), still("b.heic", unique())]);
    await addPhotos(stack, libraryId, [clip("a.mov", liveId)]);

    const every = await Promise.all(
      [one.vaultId, other.vaultId, libraryId].map((place) => shelves(running(), place)),
    );

    expect(every.flatMap((files) => Object.values(files))).toEqual(Array(8).fill("timeline"));
  });

  it("goes to the trash as one, though its clip is read only once it is there", async () => {
    if (stack === undefined) return;
    const { who, vaultId } = await keeper(stack);
    const { client } = who.signedIn;
    const liveId = unique();
    const [photo = never()] = await addPhotos(stack, vaultId, [still("a.heic", liveId)]);
    const film = await waiting(stack, vaultId, "a.mov");
    const job = await claimReading(stack, film);

    await client.mutation(api.photos.assets.archive, { photoIds: [photo], archived: true });
    await client.mutation(api.photos.assets.trash, { photoIds: [photo] });

    const { asOf } = await client.query(api.photos.trash.get, {});
    const before = await trashed(stack, vaultId, photo);

    await readWith(stack, job, film, ready(JULY, "video", liveId));

    expect(await shelves(stack, vaultId)).toEqual({ "a.heic": "trash", "a.mov": "clip" });
    expect(await client.query(api.photos.trash.get, {})).toMatchObject({ photos: 1 });
    // The clip's days start now, so whoever looked at the trash before it came empties neither.
    expect(await trashed(stack, vaultId, photo)).toBeGreaterThan(before);
    expect(
      await client.mutation(api.photos.trash.empty, { confirm: true, asOf: asOf ?? never() }),
    ).toEqual({ photos: 0 });

    await client.mutation(api.photos.assets.restore, { photoIds: [photo] });

    expect(await shelves(stack, vaultId)).toEqual({ "a.heic": "archive", "a.mov": "clip" });
  });

  it("is deleted for good with both its files, and counts both until then", async () => {
    if (stack === undefined) return;
    const { who, vaultId } = await keeper(stack);
    const { client } = who.signedIn;
    const { photo, film } = await pairIn(stack, vaultId);

    expect(await client.query(api.photos.vault.get, {})).toMatchObject({ bytes: 2000 });
    await client.mutation(api.photos.assets.trash, { photoIds: [photo] });
    expect(await client.query(api.photos.vault.get, {})).toMatchObject({ bytes: 2000 });
    expect(await client.mutation(api.photos.trash.empty, { confirm: true })).toEqual({ photos: 1 });

    await expect
      .poll(() => storedOf(running(), [photo, film]), { timeout: 30_000 })
      .toEqual([null, null]);
    await expect.poll(async () => (await client.query(api.photos.vault.get, {}))?.bytes).toBe(0);

    const garbage = await runFunction(
      stack,
      internal.photos.probe.garbageOf,
      { photoId: film },
      Schema.Array(Schema.Struct({ id: Schema.String, path: Schema.String })),
    );

    expect(garbage).not.toEqual([]);
  });

  it("leaves a clip as a video whose photo is deleted before it is read", async () => {
    if (stack === undefined) return;
    const { who, vaultId } = await keeper(stack);
    const liveId = unique();
    const [photo = never()] = await addPhotos(stack, vaultId, [still("a.heic", liveId)]);
    const film = await waiting(stack, vaultId, "a.mov");
    const job = await claimReading(stack, film);

    await who.signedIn.client.mutation(api.photos.assets.trash, { photoIds: [photo] });

    await Promise.all([
      dropFrom(stack, vaultId, [photo]),
      readWith(stack, job, film, ready(JULY, "video", liveId)),
    ]);

    // Whichever was first: the clip is gone with its photo, or is a video of its own.
    const files = await filesOf(stack, vaultId);

    expect([[], ["timeline"]]).toContainEqual(files.map(({ shelf }) => shelf));
    await shelves(stack, vaultId);

    // One that is read after it is always a video.
    const late = await waiting(stack, vaultId, "late.mov");

    await readWith(stack, await claimReading(stack, late), late, ready(JULY, "video", liveId));
    expect(idsOf(await timelinePage(who.signedIn))).toContain(late);
  });

  it("comes back whole when either of its files is sent again", async () => {
    if (stack === undefined) return;
    const { who, vaultId } = await keeper(stack);
    const { client } = who.signedIn;
    const liveId = unique();
    const names = [`${liveId}.heic`, `${liveId}.mov`] as const;

    const sent = await inOrder(names, async (name) => {
      const sha256 = hashNow();
      const uploadId = await begin(running(), who, { name, sha256 });
      const { photoId } = await committed(running(), who, uploadId, sha256);

      return { sha256, uploadId, name, photoId };
    });

    const [photo = never(), film = never()] = sent;
    const files = await filesOf(stack, vaultId);
    const [photoId, filmId] = names.map((name) => files.find((file) => file.name === name)?.id);

    if (photoId === undefined || filmId === undefined) throw new Error("The files are not there");

    await readAs(stack, photoId, liveId);
    await readWith(stack, await claimReading(stack, filmId), filmId, ready(JULY, "video", liveId));
    await inOrder([photo, film], async (file) => {
      await client.mutation(api.photos.assets.trash, { photoIds: [photoId] });

      const { name, sha256, uploadId } = file;

      expect(await start(running(), who, { name, sha256 })).toMatchObject({
        kind: "check",
        photoId,
        settled: false,
      });
      expect(
        await start(running(), who, { name, sha256, checked: foundAt(uploadId) }),
      ).toMatchObject({ kind: "have", photoId, restored: true });
      expect(await shelves(running(), vaultId)).toEqual({
        [photo.name]: "timeline",
        [film.name]: "clip",
      });
      // Nothing is left to take back.
      expect(await start(running(), who, { name, sha256 })).toMatchObject({
        photoId,
        settled: true,
      });
    });

    // The clip's own original is gone: its file takes its place, and is read again.
    const again = await begin(running(), who, {
      name: film.name,
      sha256: film.sha256,
      checked: foundAt(film.uploadId, false),
    });

    await client.mutation(api.photos.assets.trash, { photoIds: [photoId] });
    expect(
      await committed(running(), who, again, film.sha256, foundAt(film.uploadId, false)),
    ).toMatchObject({ photoId, had: false, restored: true });
    expect(await shelves(stack, vaultId)).toEqual({
      [photo.name]: "timeline",
      [film.name]: "clip",
    });
  });

  it("comes out of the trash when its clip, whose copy failed, is sent again", async () => {
    if (stack === undefined) return;
    const { who, vaultId } = await keeper(stack);
    const sha256 = hashNow();
    const liveId = unique();
    const uploadId = await begin(stack, who, { name: "a.mov", sha256 });

    await committed(stack, who, uploadId, sha256);

    const film = (await filesOf(stack, vaultId))[0]?.id ?? never();

    await readWith(stack, await claimReading(stack, film), film, ready(JULY, "video", liveId));

    const [photo = never()] = await addPhotos(stack, vaultId, [still("a.heic", liveId)]);

    await patchByHand(stack, "photos", [film], { play: "failed" });
    await who.signedIn.client.mutation(api.photos.assets.trash, { photoIds: [photo] });
    expect(
      await start(stack, who, { name: "a.mov", sha256, checked: foundAt(uploadId) }),
    ).toMatchObject({ kind: "have", photoId: photo, restored: true });
    expect(await shelves(stack, vaultId)).toEqual({ "a.heic": "timeline", "a.mov": "clip" });
  });

  it("opens its clip to whoever may see it, and to them alone", async () => {
    if (stack === undefined) return;

    const [{ who, vaultId }, viewer, other] = [
      await keeper(stack),
      await member(stack, "live-viewer"),
      await member(stack, "live-other"),
    ];

    const { client } = who.signedIn;
    const { photo, film } = await pairIn(stack, vaultId);
    const albumId = await makeAlbum(who, [photo]);

    const asked = (id: string, inAlbum = true) =>
      (["thumb", "play", "original"] as const).map((rendition) => ({
        photoId: id,
        version: "seeded",
        rendition,
        albumId: inAlbum ? albumId : null,
      }));

    const hears = (person: Member, id: string, inAlbum?: boolean) =>
      heard(running(), person, asked(id, inAlbum));

    const nothing = [null, null, null];

    expect(await hears(who, film)).toEqual(["made", "made", "original"]);
    expect(await hears(who, film, false)).toEqual(["made", "made", "original"]);
    expect(await hears(viewer, film)).toEqual(nothing);

    await shareAlbum(who, albumId, viewer);

    // Lent as the photo is: to be seen, and without the file itself.
    expect(await hears(viewer, film)).toEqual(["made", "made", null]);
    expect(await hears(viewer, film, false)).toEqual(nothing);
    expect(await hears(other, film)).toEqual(nothing);

    const lent = await get(viewer, photo, albumId);

    expect(lent).toMatchObject({
      seenIn: "album",
      live: true,
      clip: { id: film, durationMs: 3000, seals: { original: null } },
    });
    expect(Object.keys(lent.clip ?? {}).toSorted()).toEqual([
      "durationMs",
      "id",
      "seals",
      "version",
    ]);
    expect(lent.clip?.seals.play).toEqual(expect.any(String));
    expect(await refusal(get(viewer, photo))).toBe("not_found");
    expect(await refusal(get(viewer, film))).toBe("not_found");
    expect(await refusal(get(other, photo, albumId))).toBe("not_found");

    // The trash closes both, and restoring opens both.
    await client.mutation(api.photos.assets.trash, { photoIds: [photo] });
    expect(await hears(viewer, film)).toEqual(nothing);
    expect(await hears(viewer, photo)).toEqual(nothing);
    expect(await hears(who, film)).toEqual(["made", "made", "original"]);
    await client.mutation(api.photos.assets.restore, { photoIds: [photo] });
    expect(await hears(viewer, film)).toEqual(["made", "made", null]);
    await client.mutation(api.photos.albums.removePhotos, { albumId, photoIds: [photo] });
    expect(await hears(viewer, film)).toEqual(nothing);
  });

  it("takes no command on its clip alone, whose id answers the photo", async () => {
    if (stack === undefined) return;
    const { who, vaultId } = await keeper(stack);
    const { client } = who.signedIn;
    const { photo, film } = await pairIn(stack, vaultId);
    const albumId = await makeAlbum(who);
    const photoIds = [film];

    expect(await get(who, film)).toEqual(await get(who, photo));

    const refused = await Promise.all(
      [
        client.mutation(api.photos.assets.trash, { photoIds }),
        client.mutation(api.photos.assets.archive, { photoIds, archived: true }),
        client.mutation(api.photos.assets.favorite, { photoIds, favorite: true }),
        client.mutation(api.photos.albums.addPhotos, { albumId, photoIds }),
      ].map(refusal),
    );

    expect(refused).toEqual(Array(4).fill("not_found"));
  });

  it("takes over the hearts and albums its clip had as a video", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const { who, vaultId } = await keeper(stack);
    const libraryId = await makeLibrary(stack, admin, `Live ${unique()}`);
    const { client } = who.signedIn;

    await share(admin, libraryId, { kind: "user", userId: who.userId }, "view");

    await inOrder([vaultId, libraryId], async (place) => {
      const liveId = unique();
      const [film = never()] = await addPhotos(running(), place, [clip("a.mov", liveId)]);

      const [photo = never()] = await addPhotos(running(), place, [
        { ...still("a.heic"), takenAt: JULY + 5 },
      ]);

      // More albums than are handed over at once, two of which have the photo already.
      const filled = await inOrder(
        Array.from({ length: 8 }, (_, n) => n),
        (n) => makeAlbum(who, n < 2 ? [film, photo] : [film]),
      );

      // In the vault the photo is a favorite too.
      await client.mutation(api.photos.assets.favorite, {
        photoIds: place === vaultId ? [film, photo] : [film],
        favorite: true,
      });
      await readAs(running(), photo, liveId);

      await expect
        .poll(
          async () =>
            Promise.all(filled.map(async (albumId) => idsOf(await albumPage(who, albumId)))),
          { timeout: 20_000 },
        )
        .toEqual(filled.map(() => [photo]));

      const stored = await Promise.all(filled.map((albumId) => storedAlbum(running(), albumId)));

      expect(stored.map(({ count, entries }) => ({ count, entries }))).toEqual(
        filled.map(() => ({ count: 1, entries: 1 })),
      );
      expect(stored.flatMap(({ first }) => first.map(({ takenAt }) => takenAt))).toEqual(
        filled.map(() => JULY + 5),
      );
      expect(await get(who, photo)).toMatchObject({ favorite: true, live: true });

      const favorites = await client.query(api.photos.favorites.list, {
        paginationOpts: { numItems: 10, cursor: null },
      });

      expect(idsOf(favorites).filter((id) => id === photo)).toHaveLength(1);
      expect(idsOf(favorites)).not.toContain(film);
    });
  });

  it("plays each size of a shared shot with its own clip, wherever a person puts them", async () => {
    if (stack === undefined) return;
    const { who, vaultId } = await keeper(stack);
    const { client } = who.signedIn;
    const liveId = unique();
    const full = { width: 3024, height: 4032 };
    const shared = { width: 2048, height: 1536 };

    // The names say nothing, and the smaller files come first.
    const files = [
      { ...clip("a.mov", liveId), size: { width: 960, height: 720 } },
      { ...clip("b.mov", liveId), size: { width: 720, height: 960 } },
      { ...still("a.jpg", liveId), size: shared },
      { ...clip("z.mov", liveId), size: { width: 1920, height: 1440 } },
      { ...still("z.heic", liveId), size: full },
    ];

    const clips = () => clipsIn(running(), vaultId);

    const ids = await inOrder(files, async (file) => {
      const [id = never()] = await addPhotos(running(), vaultId, [file]);

      return id;
    });

    const large = ids.at(-1) ?? never();
    const whole = { "z.heic": "z.mov", "a.jpg": "a.mov" };

    expect(await clips()).toEqual(whole);
    // The second small clip is a video of its own.
    expect(await shelves(stack, vaultId)).toMatchObject({ "b.mov": "timeline", "z.mov": "clip" });

    await client.mutation(api.photos.assets.trash, { photoIds: [large] });
    expect(await clips()).toEqual(whole);
    await client.mutation(api.photos.assets.restore, { photoIds: [large] });
    expect(await clips()).toEqual(whole);

    // Deleted for good, it takes its own clip and leaves the smaller ones as they were.
    await client.mutation(api.photos.assets.trash, { photoIds: [large] });
    expect(await dropFrom(stack, vaultId, [large])).toBe(true);
    expect(await clips()).toEqual({ "a.jpg": "a.mov" });
    expect(await shelves(stack, vaultId)).toEqual({
      "a.jpg": "timeline",
      "a.mov": "clip",
      "b.mov": "timeline",
    });
  });

  it("keeps its clip in the smaller still when the larger, a duplicate, is deleted", async () => {
    if (stack === undefined) return;
    const { who, vaultId } = await keeper(stack);
    const liveId = unique();

    const [large = never()] = await addPhotos(stack, vaultId, [
      still("a.heic", liveId),
      clip("a.mov", liveId),
      { ...still("a.jpg", liveId), size: { width: 1536, height: 2048 } },
    ]);

    // In more albums than one call takes a photo out of, so that it is deleted in several.
    await inOrder(
      Array.from({ length: 30 }, (_, n) => n),
      () => makeAlbum(who, [large]),
    );
    await who.signedIn.client.mutation(api.photos.assets.trash, { photoIds: [large] });
    expect(await shelves(stack, vaultId)).toEqual({
      "a.heic": "trash",
      "a.jpg": "timeline",
      "a.mov": "clip",
    });

    const drained = async (): Promise<void> => {
      if (!(await dropFrom(running(), vaultId, [large]))) await drained();
    };

    await drained();
    expect(await shelves(stack, vaultId)).toEqual({ "a.jpg": "timeline", "a.mov": "clip" });
    expect(await clipsIn(stack, vaultId)).toEqual({ "a.jpg": "a.mov" });
  });

  it("goes with its clip though a duplicate without one is in the trash too", async () => {
    if (stack === undefined) return;
    const { who, vaultId } = await keeper(stack);
    const liveId = unique();

    const [large = never(), small = never()] = await addPhotos(stack, vaultId, [
      sized(still("a.heic", liveId), 0),
      sized(still("a.jpg", liveId), 1),
      clip("a.mov", liveId),
    ]);

    await who.signedIn.client.mutation(api.photos.assets.trash, { photoIds: [large, small] });
    expect(await dropFrom(stack, vaultId, [large])).toBe(true);
    expect(await shelves(stack, vaultId)).toEqual({ "a.jpg": "trash" });
  });

  it("leaves one whole photo and an empty trash as its duplicates are deleted", async () => {
    if (stack === undefined) return;
    const { who, vaultId } = await keeper(stack);
    const { client } = who.signedIn;

    /** Three photos with a clip each and a smaller one with none, whose three are in the trash. */
    const duplicates = async () => {
      const liveId = unique();
      const names = [0, 1, 2].map((n) => `${n} ${liveId}`);

      const stills = await addPhotos(running(), vaultId, [
        ...names.map((name, n) => sized(still(`${name}.heic`, liveId), n)),
        sized(still(`kept ${liveId}.jpg`, liveId), 3),
        ...names.map((name, n) => sized(clip(`${name}.mov`, liveId), n)),
      ]);

      // The smallest first, so each has a time of its own there.
      await inOrder(stills.slice(0, 3).toReversed(), (id) =>
        client.mutation(api.photos.assets.trash, { photoIds: [id] }),
      );

      return { liveId, stills };
    };

    // In one call, whatever its order: the largest clip stays, and those that nobody needs go.
    const once = await duplicates();

    expect(await dropFrom(stack, vaultId, once.stills.slice(0, 3).toReversed())).toBe(true);
    expect(await clipsIn(stack, vaultId)).toEqual({
      [`kept ${once.liveId}.jpg`]: `0 ${once.liveId}.mov`,
    });
    expect(Object.keys(await shelves(stack, vaultId))).toHaveLength(2);

    // In several, as in a full trash: each clip moves up, and none of the trash is there for longer.
    const later = await duplicates();
    const [first = never(), second = never(), third = never()] = later.stills;
    const { asOf } = await client.query(api.photos.trash.get, {});
    const times = [await trashed(stack, vaultId, second), await trashed(stack, vaultId, third)];

    expect(await dropFrom(stack, vaultId, [first])).toBe(true);
    expect(await clipsIn(stack, vaultId)).toMatchObject({
      [`1 ${later.liveId}.heic`]: `0 ${later.liveId}.mov`,
      [`2 ${later.liveId}.heic`]: `1 ${later.liveId}.mov`,
      [`kept ${later.liveId}.jpg`]: `2 ${later.liveId}.mov`,
    });
    // The clip of the second is in the trash since that was put there, and not for less long.
    expect(await trashed(stack, vaultId, second)).toBe(times[0]);
    expect(await trashed(stack, vaultId, third)).toBe(times[0]);
    expect(times[1]).toBeLessThan(times[0] ?? never());
    await client.mutation(api.photos.trash.empty, { confirm: true, asOf: asOf ?? never() });
    await expect
      .poll(async () => (await client.query(api.photos.trash.get, {})).photos, { timeout: 30_000 })
      .toBe(0);
    expect(Object.keys(await clipsIn(stack, vaultId)).toSorted()).toEqual(
      [once, later].map(({ liveId }) => `kept ${liveId}.jpg`).toSorted(),
    );
    expect(Object.values(await shelves(stack, vaultId)).toSorted()).toEqual([
      "clip",
      "clip",
      "timeline",
      "timeline",
    ]);
  });

  it("stays no longer in the trash for a clip that another photo had", async () => {
    if (stack === undefined) return;
    const { who, vaultId } = await keeper(stack);
    const { client } = who.signedIn;

    /** Four photos, the largest first, with a clip for each of the first `clips`. */
    const duplicates = (clips: number) => {
      const liveId = unique();

      return addPhotos(running(), vaultId, [
        ...[0, 1, 2, 3].map((n) => sized(still(`${clips} ${n}.heic`, liveId), n)),
        ...Array.from({ length: clips }, (_, n) => sized(clip(`${clips} ${n}.mov`, liveId), n)),
      ]);
    };

    const trash = (photoId: Id<"photos">) =>
      client.mutation(api.photos.assets.trash, { photoIds: [photoId] });

    // The third gets the clip of the second, which is on show, as the first is deleted.
    const [largest = never(), , bare = never()] = await duplicates(2);

    await trash(bare);
    await trash(largest);

    // The third gets the clip of the second, which is in the trash for longer.
    const [first = never(), second = never(), third = never()] = await duplicates(3);

    await inOrder([first, second, third], trash);

    const { asOf } = await client.query(api.photos.trash.get, {});
    const times = [await trashed(stack, vaultId, bare), await trashed(stack, vaultId, third)];

    expect(await trashed(stack, vaultId, second)).toBeLessThan(times[1] ?? never());
    expect(await dropFrom(stack, vaultId, [largest])).toBe(true);
    expect(await dropFrom(stack, vaultId, [first])).toBe(true);
    expect(await clipsIn(stack, vaultId)).toEqual({
      "2 1.heic": "2 0.mov",
      "2 2.heic": "2 1.mov",
      "3 1.heic": "3 0.mov",
      "3 2.heic": "3 1.mov",
      "3 3.heic": "3 2.mov",
    });
    expect([await trashed(stack, vaultId, bare), await trashed(stack, vaultId, third)]).toEqual(
      times,
    );

    // The next batch of the same emptying takes them all.
    await client.mutation(api.photos.trash.empty, { confirm: true, asOf: asOf ?? never() });
    await expect
      .poll(async () => (await client.query(api.photos.trash.get, {})).photos, { timeout: 30_000 })
      .toBe(0);
    expect(Object.keys(await clipsIn(stack, vaultId)).toSorted()).toEqual([
      "2 1.heic",
      "2 3.heic",
      "3 3.heic",
    ]);
  });

  it("pairs up the first 16 files of a kind with one id, and hides none of the rest", async () => {
    if (stack === undefined) return;
    const { vaultId } = await keeper(stack);
    const liveId = unique();
    // The last by name are read first, so each one read later takes the place of another.
    const numbers = Array.from({ length: 19 }, (_, n) => 18 - n);

    const ids = await addPhotos(
      stack,
      vaultId,
      numbers.flatMap((n) => [still(`${two(n)}.heic`), clip(`${two(n)}.mov`)]),
    );

    await inOrder(ids, (id) => readAs(running(), id, liveId));

    /** Holds that the 16 from `first` on are joined, each to its own, and no clip is hidden besides. */
    const joinsFrom = async (first: number) => {
      const files = await filesOf(running(), vaultId);
      const nameOf = new Map(files.map(({ id, name }) => [id, name]));

      const clips = files.flatMap(({ name, clip: its }) =>
        its === null ? [] : [`${name} ${nameOf.get(its) ?? "none"}`],
      );

      expect(clips.toSorted()).toEqual(
        Array.from({ length: 16 }, (_, n) => `${two(first + n)}.heic ${two(first + n)}.mov`),
      );
      expect(files.filter(({ shelf }) => shelf === "clip")).toHaveLength(16);
      await shelves(running(), vaultId);
    };

    await joinsFrom(0);
    // The first two say another id once they are read again, and the next move up.
    await inOrder(ids.slice(-2), (id) => readAs(running(), id, null));
    await joinsFrom(1);
  });

  it("falls apart in a scan that loses one file, and is whole once it is back", async () => {
    if (stack === undefined) return;
    const { admin, libraryId, upsert, lose, end } = await scanning(stack);
    const liveId = unique();

    expect(await upsert(["a.heic", "a.mov"])).toMatchObject({ value: { added: 2, reading: 2 } });

    const files = await filesOf(stack, libraryId);
    const photo = files.find(({ name }) => name === "a.heic")?.id ?? never();
    const film = files.find(({ name }) => name === "a.mov")?.id ?? never();
    const { lease: reading } = await claimReading(stack, photo);

    await commit(stack, reading, photo, ready(JULY, "image", liveId));
    await commit(stack, reading, film, ready(JULY, "video", liveId));
    await finish(stack, reading);

    const JOINED = { "a.heic": "timeline", "a.mov": "clip" };

    expect(await shelves(stack, libraryId)).toEqual(JOINED);

    // The photo's file goes, and its clip is a video of its own meanwhile.
    expect(await lose(["a.heic"])).toMatchObject({ value: { marked: 0 } });
    expect(await shelves(stack, libraryId)).toEqual({ "a.heic": "missing", "a.mov": "timeline" });
    expect(await upsert(["a.heic", "a.mov"])).toMatchObject({ value: { added: 0, reading: 0 } });
    expect(await shelves(stack, libraryId)).toEqual(JOINED);

    // The clip's file goes, and the photo is a plain one.
    await lose(["a.mov"]);
    expect(await shelves(stack, libraryId)).toEqual({ "a.heic": "timeline", "a.mov": "missing" });
    expect(await get(admin, photo)).toMatchObject({ live: false, clip: null });
    await lose(["a.heic"]);
    // Both are back in one call.
    expect(await upsert(["a.mov", "a.heic"])).toMatchObject({ value: { added: 1, reading: 0 } });
    expect(await shelves(stack, libraryId)).toEqual(JOINED);

    // A changed file stays what it was until it is read, and then is what it says.
    expect(await upsert(["a.mov"], JULY + 1)).toMatchObject({ value: { added: 0, reading: 1 } });
    expect(await shelves(stack, libraryId)).toEqual(JOINED);
    await readWith(stack, await claimReading(stack, film), film, ready(JULY, "video", null));
    expect(await shelves(stack, libraryId)).toEqual({ "a.heic": "timeline", "a.mov": "timeline" });
    await end();
  });

  it("takes the clip along to another file once that is read as the larger one", async () => {
    if (stack === undefined) return;
    const { libraryId, upsert, end } = await scanning(stack);
    const liveId = unique();

    await upsert(["a.heic", "b.heic", "a.mov"]);

    const files = await filesOf(stack, libraryId);
    const idOf = (wanted: string) => files.find(({ name }) => name === wanted)?.id ?? never();
    const small = idOf("b.heic");
    const { lease } = await claimReading(stack, small);

    await commit(stack, lease, idOf("a.heic"), ready(JULY, "image", liveId));
    await commit(stack, lease, small, ready(JULY, "image", liveId));
    await commit(stack, lease, idOf("a.mov"), ready(JULY, "video", liveId));
    await finish(stack, lease);
    expect(await clipsIn(stack, libraryId)).toEqual({ "a.heic": "a.mov" });

    // Its size is all that is new as the changed file is read.
    await upsert(["b.heic"], JULY + 1);
    await readWith(
      stack,
      await claimReading(stack, small),
      small,
      ready(JULY, "image", liveId, { width: 800, height: 600 }),
    );
    await end();
    expect(await clipsIn(stack, libraryId)).toEqual({ "b.heic": "a.mov" });
  });

  it("is counted right in a library as its photo cannot be read any more", async () => {
    if (stack === undefined) return;
    const { libraryId, upsert, end } = await scanning(stack);

    await upsert(["a.heic", "a.mov"]);

    const files = await filesOf(stack, libraryId);
    const photo = files.find(({ name }) => name === "a.heic")?.id ?? never();
    const film = files.find(({ name }) => name === "a.mov")?.id ?? never();
    const { lease } = await claimReading(stack, photo);
    const liveId = unique();

    await commit(stack, lease, photo, ready(JULY, "image", liveId));
    await commit(stack, lease, film, ready(JULY, "video", liveId));
    await finish(stack, lease);
    await upsert(["a.heic"], JULY + 1);

    const again = await claimReading(stack, photo);

    // Its last try.
    await patchByHand(stack, "photos", [photo], { tries: 2 });
    await commit(stack, again.lease, photo, { outcome: "failed" });
    await finish(stack, again.lease);
    await end();
    expect(await shelves(stack, libraryId)).toEqual({ "a.heic": "timeline", "a.mov": "timeline" });
  });

  it("costs a scan as much as other files, however many folders the library has", async () => {
    if (stack === undefined) return;
    const names = Array.from({ length: 32 }, (_, n) => two(n));

    /** What losing 32 stills reads, and what writing 32 clips that changed writes. */
    const costs = async (folders: number, pairs: boolean) => {
      const { libraryId, upsert, lose, end } = await scanning(running(), folders);
      const stills = names.map((name) => `${name}.heic`);
      const films = names.map((name) => `${name}.mov`);

      await upsert([...stills, ...films]);

      const files = await filesOf(running(), libraryId);

      if (pairs) {
        await inOrder(files, ({ id, name }) =>
          readAs(running(), id, `${libraryId} ${name.slice(0, 2)}`),
        );
      }

      const changing = await logMark(running());

      await upsert(films, JULY + 1);

      const [changed = never()] = await usageSince(
        running(),
        changing,
        api.photos.scanner.upsert,
        1,
      );

      const losing = await logMark(running());

      await lose(stills);

      const [lost = never()] = await usageSince(running(), losing, api.photos.scanner.missing, 1);

      await end();

      return { reads: lost.reads, writes: changed.writes };
    };

    const [one, many, plain] = [
      await costs(1, true),
      await costs(16, true),
      await costs(16, false),
    ];

    process.stdout.write(
      `32 stills lost: ${one.reads} documents with a folder, ${many.reads} with 16\n`,
    );
    // Fewer than each id would add that had the folders read for it.
    expect(many.reads - one.reads).toBeLessThan(15 * 8);
    expect(many.writes).toBe(plain.writes);
  });

  it("frees a clip whose photo cannot be read any more", async () => {
    if (stack === undefined) return;
    const { who, vaultId } = await keeper(stack);
    const { photo, film } = await pairIn(stack, vaultId);

    await who.signedIn.client.mutation(api.photos.assets.archive, {
      photoIds: [photo],
      archived: true,
    });
    await readAs(stack, photo, null);

    const files = await filesOf(stack, vaultId);

    expect(files.map(({ id, shelf, clip: its }) => ({ id, shelf, its }))).toEqual(
      expect.arrayContaining([
        { id: photo, shelf: "archive", its: null },
        { id: film, shelf: "archive", its: null },
      ]),
    );
    await shelves(stack, vaultId);

    // From the trash both go back to where they were.
    const other = await pairIn(stack, vaultId);
    const { client } = who.signedIn;

    await client.mutation(api.photos.assets.archive, { photoIds: [other.photo], archived: true });
    await client.mutation(api.photos.assets.trash, { photoIds: [other.photo] });
    await readAs(stack, other.photo, null);
    await client.mutation(api.photos.assets.restore, { photoIds: [other.photo, other.film] });
    expect(Object.values(await shelves(stack, vaultId))).toEqual(Array(4).fill("archive"));
  });

  it("is written by no one who read it before it changed", async () => {
    if (stack === undefined) return;
    const { vaultId } = await keeper(stack);
    const { photo, film } = await pairIn(stack, vaultId);

    await expect(
      runFunction(
        stack,
        internal.photos.probe.revert,
        { photoId: photo, clipId: film },
        Schema.Null,
      ),
    ).rejects.toThrow("changed since it was read");
    expect((await filesOf(stack, vaultId)).find(({ id }) => id === photo)?.clip).toBe(film);
  });

  it("goes with the account it is in, whole and with what is left over", async () => {
    if (stack === undefined) return;
    const { who, vaultId } = await keeper(stack);
    const liveId = unique();

    await inOrder([1, 2, 3], () => pairIn(running(), vaultId));
    await pairIn(stack, vaultId, liveId);
    await addPhotos(stack, vaultId, [still("copy.jpg", liveId)]);
    await removeAccount(await sharedAdmin(stack), who);
    expect(await leftOf(stack, vaultId, who.userId)).toMatchObject({ photos: false, bytes: false });
  });

  it("keeps the hearts and albums of a video that is no clip any more", async () => {
    if (stack === undefined) return;
    const { who, vaultId } = await keeper(stack);
    const [film = never()] = await addPhotos(stack, vaultId, [clip("a.mov")]);
    const albumId = await makeAlbum(who, [film]);

    await who.signedIn.client.mutation(api.photos.assets.favorite, {
      photoIds: [film],
      favorite: true,
    });
    // What was still to be handed over when its photo went.
    await runFunction(stack, internal.photos.carry.rest, { clipId: film }, Schema.Null);
    expect(await storedAlbum(stack, albumId)).toMatchObject({ count: 1, entries: 1 });
    expect(await isFavorite(who, film)).toBe(true);
  });

  it("leaves nothing hidden or behind when a library lets go of one file's folder", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);

    await inOrder(["still", "clip"] as const, async (gone) => {
      const libraryId = await makeLibrary(running(), admin, `Live ${unique()}`);
      const liveId = unique();
      const { photo, film } = await pairIn(running(), libraryId, liveId);

      await letGo(running(), [gone === "still" ? photo : film]);

      // Read again meanwhile, the other is joined to nothing that a purge is to delete.
      const kept = gone === "still" ? film : photo;

      await readAs(running(), kept, null);
      await readAs(running(), kept, liveId);
      expect(Object.values(await shelves(running(), libraryId))).toEqual(["timeline", "timeline"]);

      expect(await purge(running(), libraryId)).toBe(1);
      expect(Object.values(await shelves(running(), libraryId))).toEqual(["timeline"]);

      const [left] = await filesOf(running(), libraryId);

      expect(left).toMatchObject({ id: kept, clip: null });

      // Not read again meanwhile, it is still joined as the purge finds the other.
      const joined = await pairIn(running(), libraryId);

      await letGo(running(), [gone === "still" ? joined.photo : joined.film]);
      expect(await purge(running(), libraryId)).toBe(1);
      expect(Object.values(await shelves(running(), libraryId))).toEqual(["timeline", "timeline"]);
    });
  });

  it("leaves a video of a folder that stays its heart and albums, as a large one goes", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const libraryId = await makeLibrary(stack, admin, `Live ${unique()}`);
    const liveId = unique();
    const small = { width: 960, height: 720 };

    const [film = never()] = await addPhotos(stack, libraryId, [
      { ...clip("kept.mov", liveId), size: small },
    ]);

    const albumId = await makeAlbum(admin, [film]);

    await admin.signedIn.client.mutation(api.photos.assets.favorite, {
      photoIds: [film],
      favorite: true,
    });

    // More clips than a call takes, so the clip of the same id goes in a call before its photo.
    const others = Array.from({ length: 105 }, () => unique());

    await letGo(
      stack,
      await addPhotos(stack, libraryId, [
        { ...clip("a.mov", liveId), takenAt: JULY - 5 },
        { ...still("a.heic", liveId), takenAt: JULY + 5 },
        ...others.flatMap((name) => [still(`${name}.heic`, name), clip(`${name}.mov`, name)]),
      ]),
    );
    expect(await clipsIn(stack, libraryId)).toMatchObject({ "a.heic": "a.mov" });
    expect(await purge(stack, libraryId)).toBeGreaterThan(2);
    expect(await shelves(stack, libraryId)).toEqual({ "kept.mov": "timeline" });
    expect(await isFavorite(admin, film)).toBe(true);
    expect(await storedAlbum(stack, albumId)).toMatchObject({ count: 1, entries: 1 });
  });

  it("costs a page of the timeline no more to read than other photos", async () => {
    if (stack === undefined) return;
    const { who, vaultId } = await keeper(stack);
    const other = await keeper(stack);
    const names = Array.from({ length: 200 }, (_, n) => `${n} ${unique()}`);

    await addPhotos(
      stack,
      vaultId,
      names.flatMap((name) => [still(name, name), clip(name, name)]),
    );
    await addPhotos(
      stack,
      other.vaultId,
      names.map((name) => still(name)),
    );

    const [live, plain] = [await readsOf(who), await readsOf(other.who)];

    process.stdout.write(`a page of 200: ${live} documents Live Photos, ${plain} plain photos\n`);
    expect(live).toBe(plain);
  });

  it("deletes 100 of them, each in many albums, in few calls", async () => {
    if (stack === undefined) return;
    const { who, vaultId } = await keeper(stack);
    const names = Array.from({ length: 100 }, (_, n) => `${n} ${unique()}`);

    const photos = await addPhotos(
      stack,
      vaultId,
      names.map((name) => still(name, name)),
    );

    const albums = await inOrder(
      Array.from({ length: 5 }, (_, n) => n),
      () => makeAlbum(who, photos),
    );

    await who.signedIn.client.mutation(api.photos.assets.favorite, {
      photoIds: [...photos],
      favorite: true,
    });
    await addPhotos(
      stack,
      vaultId,
      names.map((name) => clip(name, name)),
    );

    const drain = async (left: number): Promise<number> =>
      (await dropFrom(running(), vaultId, photos)) ? left : drain(left + 1);

    expect(await drain(1)).toBeLessThanOrEqual(3);
    expect(await filesOf(stack, vaultId)).toEqual([]);

    const stored = await Promise.all(albums.map((albumId) => storedAlbum(running(), albumId)));

    expect(stored.map(({ count, entries }) => ({ count, entries }))).toEqual(
      albums.map(() => ({ count: 0, entries: 0 })),
    );
    await shelves(stack, vaultId);
  });
});
