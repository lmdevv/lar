import { join } from "node:path";

import { photoImagePath } from "@lar-media/contracts/photo-seal";
import type { PhotoRendition } from "@lar-media/contracts/photo-seal";
import { DERIVED_FILES, versionFolder } from "@lar-media/contracts/photos";
import type { Platform } from "@lar-media/sdk/effect";
import { Effect, Exit, Option, Schema, Scope } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import * as Disk from "../photos/testing/disk.ts";
import {
  cornerPicture,
  noisyVideo,
  photoToolsAvailable,
} from "../photos/testing/photo-fixtures.ts";
import { makeWorkDir, removeDir } from "../testing/core-host.ts";
import {
  core,
  eventually,
  issueServiceKey,
  personIn,
  runHost,
  signInAgain,
  startCoreServer,
} from "../testing/core-stack.ts";
import type { CoreServer, Person } from "../testing/core-stack.ts";

let scope: Scope.Closeable;

let workDir = "";

let folder = "";

let photosDir = "";

let admin: Person;

let server: CoreServer;

let libraryId: Option.Option<Platform.Id<"libraries">> = Option.none();

const library = (): Platform.Id<"libraries"> =>
  Option.getOrThrowWith(libraryId, () => new Error("The photo library was not created"));

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

const MIB = 1024 * 1024;

const timelineOf = async ({ platform }: Person) =>
  (
    await run(
      platform.photos.timeline.page({
        shelf: "timeline",
        paginationOpts: { numItems: 200, cursor: null },
      }),
    )
  ).page;

/** The first photo of a kind, with every seal, as a viewer reads it. */
const viewed = async (person: Person, kind: "image" | "video") => {
  const tile = (await timelineOf(person)).find((photo) => photo.kind === kind);

  if (tile === undefined) throw new Error(`The library shows no ${kind}`);

  return run(person.platform.photos.assets.get({ photoId: tile.id }));
};

type Photo = Awaited<ReturnType<typeof viewed>>;

/** What an address is made of; a list's photo has the seals of its pictures alone. */
type Addressed = Pick<Photo, "id" | "version"> & {
  readonly seals: Partial<Photo["seals"]>;
};

const passOf = async ({ platform }: Person): Promise<string> =>
  (await run(platform.photos.images.pass())).ticket;

/** The address of a photo's file, made of nothing but what the photo's read and the pass gave. */
const addressOf = (
  { id, version, seals }: Addressed,
  rendition: PhotoRendition,
  ticket: string,
  album: { readonly albumId?: string } = {},
) =>
  `${server.baseUrl}${photoImagePath({
    photoId: id,
    version,
    rendition,
    seal: seals[rendition] ?? "none",
    ticket,
    ...album,
  })}`;

const load = (tile: Addressed, rendition: PhotoRendition, ticket: string, init: RequestInit = {}) =>
  fetch(addressOf(tile, rendition, ticket), init);

const statusOf = async (answer: Promise<Response>): Promise<number> => {
  const { status, body } = await answer;

  await body?.cancel();

  return status;
};

/** Waits until every photo of the library is read, and the video's copy is made. */
const settled = (count: number) =>
  eventually(
    `${String(count)} photos to be read`,
    async () => {
      const photos = await timelineOf(admin);

      return photos.length === count &&
        photos.every(({ state }) => state === "ready") &&
        (await viewed(admin, "video")).seals.play !== null
        ? Option.some(photos)
        : Option.none();
    },
    120_000,
  );

/** How many files each question to the core asked about, from line `from` of the log. */
const askedSince = (from: number): ReadonlyArray<number> =>
  server
    .logged()
    .slice(from)
    .flatMap((line) => {
      const files = /PhotoVisibility\.asked.*?"files":(?<files>\d+)/u.exec(line)?.groups?.["files"];

      return files === undefined ? [] : [Number(files)];
    });

describe.skipIf(core === undefined || !(await photoToolsAvailable()))(
  "a photo's files through the server and the core",
  () => {
    beforeAll(async () => {
      scope = await run(Scope.make());
      workDir = await makeWorkDir("media-photo-images-");
      folder = join(workDir, "library", "photos");
      photosDir = join(workDir, "photos state");

      await Disk.makeFolder(folder);
      await cornerPicture(join(folder, "beach.jpg"), 1600, 1200);
      await noisyVideo(join(folder, "VID_20220305_101112.mp4"), 8);

      admin = await personIn(scope, "admin");

      server = await startCoreServer(scope, {
        serviceKey: await issueServiceKey(),
        libraryRoot: join(workDir, "library"),
        workDir: join(workDir, "server"),
        env: { PHOTOS_DIR: photosDir },
      });

      const created = await run(
        admin.platform.core.libraries.create({
          name: "Stack images",
          kind: "photos",
          folders: [folder],
        }),
      );

      libraryId = Option.some(created.libraryId);
      await settled(2);
    }, 180_000);

    afterAll(async () => {
      if (Option.isSome(libraryId)) {
        await run(
          admin.platform.core.libraries.remove({ libraryId: libraryId.value }).pipe(Effect.ignore),
        );
      }

      await run(Scope.close(scope, Exit.void));
      await removeDir(workDir);
    }, 60_000);

    it("load a picture's thumbnail, preview, and original", async () => {
      const photo = await viewed(admin, "image");
      const ticket = await passOf(admin);
      const made = join(photosDir, versionFolder(photo.id, photo.version ?? ""));

      const files = {
        thumb: join(made, DERIVED_FILES.thumb),
        preview: join(made, DERIVED_FILES.preview),
        original: join(folder, "beach.jpg"),
      };

      const loaded = await Promise.all(
        (["thumb", "preview", "original"] as const).map(async (rendition) => {
          const answer = await load(photo, rendition, ticket);
          const bytes = Buffer.from(await answer.arrayBuffer());

          return {
            status: answer.status,
            type: answer.headers.get("content-type"),
            same: bytes.equals(await Disk.bytesOf(files[rendition])),
          };
        }),
      );

      expect(loaded).toEqual(loaded.map(() => ({ status: 200, type: "image/jpeg", same: true })));
      expect(photo.seals.play).toBeNull();

      const first = await load(photo, "thumb", ticket);
      const etag = first.headers.get("etag") ?? "";

      await first.body?.cancel();
      expect(
        await statusOf(load(photo, "thumb", ticket, { headers: { "if-none-match": etag } })),
      ).toBe(304);
    }, 60_000);

    it("load a video by ranges", async () => {
      const video = await viewed(admin, "video");
      const ticket = await passOf(admin);
      const parts: Array<Buffer> = [];
      let size = Number.POSITIVE_INFINITY;

      const next = async (from: number): Promise<Buffer> => {
        const answer = await load(video, "play", ticket, {
          headers: { range: `bytes=${String(from)}-` },
        });

        const bytes = Buffer.from(await answer.arrayBuffer());

        expect(answer.status).toBe(206);
        size = Number(answer.headers.get("content-range")?.split("/")[1]);
        parts.push(bytes);

        return from + bytes.length < size ? next(from + bytes.length) : Buffer.concat(parts);
      };

      const whole = await next(0);
      const play = join(photosDir, versionFolder(video.id, video.version ?? ""), "play.mp4");

      expect(whole.equals(await Disk.bytesOf(play))).toBe(true);
      expect(size).toBeGreaterThan(16 * MIB);
      expect(parts.slice(0, -1).map((part) => part.length)).toEqual(
        parts.slice(0, -1).map(() => 8 * MIB),
      );
    }, 60_000);

    it("open to whom the library is shared with, while it is, and never by a copied address", async () => {
      const photo = await viewed(admin, "image");
      const other = await personIn(scope, "member", "viewer");
      const { userId } = await run(other.platform.core.auth.sessions.current());
      const resource = { type: "library" as const, id: library() };
      const principal = { kind: "user" as const, userId };
      const theirPass = await passOf(other);

      // Someone else's address, with their pass and with one's own.
      expect(await statusOf(load(photo, "thumb", theirPass))).toBe(404);
      expect(
        await statusOf(
          load(
            { ...photo, seals: { ...photo.seals, original: photo.seals.thumb } },
            "original",
            await passOf(admin),
          ),
        ),
      ).toBe(404);

      await run(admin.platform.core.permissions.grants.set({ resource, principal, level: "view" }));

      const theirs = await viewed(other, "image");

      expect(theirs.id).toBe(photo.id);
      expect(await statusOf(load(theirs, "thumb", theirPass))).toBe(200);

      await run(admin.platform.core.permissions.grants.remove({ resource, principal }));
      expect(await statusOf(load(theirs, "thumb", theirPass))).toBe(404);
    }, 60_000);

    it("close when the session that read them ends", async () => {
      const again = await signInAgain(scope, admin);
      const photo = await viewed(again, "image");
      const ticket = await passOf(again);

      expect(await statusOf(load(photo, "thumb", ticket))).toBe(200);
      await run(again.platform.session.signOut);

      await eventually("the pass to stop working", async () => {
        const status = await statusOf(load(photo, "thumb", ticket));

        return status === 401 ? Option.some(status) : Option.none();
      });
      expect(await statusOf(load(await viewed(admin, "image"), "thumb", await passOf(admin)))).toBe(
        200,
      );
    }, 60_000);

    it("open through an album to whoever it is shared with, without the original, until it is not", async () => {
      const owner = await personIn(scope, "member", "lender");
      const friend = await personIn(scope, "member", "friend");
      const { userId } = await run(owner.platform.core.auth.sessions.current());
      const friends = await run(friend.platform.core.auth.sessions.current());
      const vaultId = await runHost("photos/probe:vault", { ownerId: userId }, Schema.String);

      const [photoId = ""] = await runHost(
        "photos/probe:add",
        { place: vaultId, photos: [{ name: "lent.jpg", takenAt: 0 }] },
        Schema.Array(Schema.String),
      );

      const [tile] = await timelineOf(owner);

      if (tile === undefined || tile.id !== photoId) throw new Error("the vault shows no photo");

      const made = join(photosDir, versionFolder(tile.id, "seeded"));

      await Disk.makeFolder(made);
      await cornerPicture(join(made, DERIVED_FILES.thumb), 480, 360);

      const { albums } = owner.platform.photos;
      const { albumId } = await run(albums.create({ name: "Lent" }));
      const principal = { kind: "user" as const, userId: friends.userId };

      await run(albums.addPhotos({ albumId, photoIds: [tile.id] }));
      await run(albums.share({ albumId, principal }));

      const lent = await run(friend.platform.photos.assets.get({ photoId: tile.id, albumId }));
      const ticket = await passOf(friend);

      const opens = (rendition: PhotoRendition, album: { readonly albumId?: string }) =>
        statusOf(fetch(addressOf(lent, rendition, ticket, album)));

      expect(lent.seals.original).toBeNull();
      expect(await opens("thumb", { albumId })).toBe(200);
      expect(await opens("thumb", {})).toBe(404);
      expect(await opens("original", { albumId })).toBe(404);

      await run(albums.unshare({ albumId, principal }));
      expect(await opens("thumb", { albumId })).toBe(404);
    }, 60_000);

    it("load 200 thumbnails asked for at once, and again from what the browser kept", async () => {
      const owner = await personIn(scope, "member", "scroller");
      const { userId } = await run(owner.platform.core.auth.sessions.current());
      const vaultId = await runHost("photos/probe:vault", { ownerId: userId }, Schema.String);
      const thumb = join(workDir, "thumb.jpg");

      const photoIds = await runHost(
        "photos/probe:add",
        {
          place: vaultId,
          photos: Array.from({ length: 200 }, (_, n) => ({
            name: `IMG_${String(n)}.jpg`,
            takenAt: Date.UTC(2024, 0, 1) + n,
          })),
        },
        Schema.Array(Schema.String),
      );

      await cornerPicture(thumb, 480, 360);
      await Promise.all(
        photoIds.map(async (id) => {
          const made = join(photosDir, versionFolder(id, "seeded"));

          await Disk.makeFolder(made);
          await Disk.copyOver(thumb, join(made, DERIVED_FILES.thumb));
        }),
      );

      const photos = await timelineOf(owner);
      const ticket = await passOf(owner);

      const page = async (etags: ReadonlyArray<string>) => {
        const from = server.logged().length;
        const started = performance.now();

        const answers = await Promise.all(
          photos.map(async (photo, n) => {
            const kept = etags[n];

            const answer = await load(
              photo,
              "thumb",
              ticket,
              kept === undefined ? {} : { headers: { "if-none-match": kept } },
            );

            await answer.arrayBuffer();

            return { status: answer.status, etag: answer.headers.get("etag") ?? "" };
          }),
        );

        return { answers, ms: performance.now() - started, asked: askedSince(from) };
      };

      const first = await page([]);
      const repeat = await page(first.answers.map(({ etag }) => etag));

      for (const [label, { ms, asked }] of [
        ["first load", first],
        ["repeat", repeat],
      ] as const) {
        process.stdout.write(
          `200 thumbnails, ${label}: ${ms.toFixed(0)} ms, ${String(asked.length)} questions to the core, of ${asked.join(", ")} files\n`,
        );
        expect(asked.reduce((sum, files) => sum + files, 0)).toBe(200);
      }

      expect(first.answers.map(({ status }) => status)).toEqual(photos.map(() => 200));
      expect(repeat.answers.map(({ status }) => status)).toEqual(photos.map(() => 304));
    }, 120_000);

    it("change address with the photo's version, and go when the file does", async () => {
      const before = await viewed(admin, "image");
      const file = join(folder, "beach.jpg");
      const ticket = await passOf(admin);

      await cornerPicture(join(workDir, "new.jpg"), 1000, 500);
      await Disk.copyOver(join(workDir, "new.jpg"), file);
      await run(admin.platform.core.libraries.scan({ libraryId: library() }));

      const after = await eventually(
        "the new version",
        async () => {
          const photo = await viewed(admin, "image");

          return photo.version === before.version ? Option.none() : Option.some(photo);
        },
        120_000,
      );

      expect(after.id).toBe(before.id);
      expect(await statusOf(load(before, "thumb", ticket))).toBe(404);
      expect(await statusOf(load(after, "thumb", ticket))).toBe(200);
      expect(await statusOf(load(after, "original", ticket))).toBe(200);

      await Disk.remove(file);
      expect(await statusOf(load(after, "original", ticket))).toBe(404);
      expect(await statusOf(load(after, "thumb", ticket))).toBe(200);
    }, 180_000);
  },
);
