import { join } from "node:path";

import { DERIVED_FILES, originalPath, versionFolder } from "@lar-media/contracts/photos";
import type { Platform } from "@lar-media/sdk/effect";
import { Effect, Exit, Option, Schema, Scope } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import * as Disk from "../photos/testing/disk.ts";
import {
  cornerPicture,
  cornerVideo,
  heif,
  livePair,
  photoToolsAvailable,
  rawWith,
  redHlgVideo,
  tag,
  tagsIn,
  videoFacts,
} from "../photos/testing/photo-fixtures.ts";
import { makeWorkDir, removeDir } from "../testing/core-host.ts";
import {
  core,
  eventually,
  issueServiceKey,
  personIn,
  runHost,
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

const ScanEnd = Schema.Struct({
  status: Schema.String,
  message: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
});

/**
 * Asks for a scan of the library and waits for its own scan to end. The server scans by itself too
 * when a file changes, so what a test changed may be found before this scan.
 */
const scanNow = async (): Promise<typeof ScanEnd.Type> => {
  const queued = await run(admin.platform.core.libraries.scan({ libraryId: library() }));

  const job = await eventually(
    "the scan to end",
    async () => {
      const found = await runHost("core/jobs/admin:get", { jobId: queued.jobId }, ScanEnd);

      return ["succeeded", "failed"].includes(found.status) ? Option.some(found) : Option.none();
    },
    120_000,
  );

  return queued.created ? job : scanNow();
};

const timeline = async () =>
  (
    await run(
      admin.platform.photos.timeline.page({
        shelf: "timeline",
        paginationOpts: { numItems: 50, cursor: null },
      }),
    )
  ).page;

const Stored = Schema.Array(
  Schema.NullOr(
    Schema.Struct({
      shelf: Schema.String,
      state: Schema.String,
      batch: Schema.NullOr(Schema.String),
      version: Schema.NullOr(Schema.String),
      play: Schema.NullOr(Schema.String),
    }),
  ),
);

const stored = async (photoIds: ReadonlyArray<string>) =>
  (await runHost("photos/probe:stored", { photoIds: [...photoIds] }, Stored)).map((photo) => {
    if (photo === null) throw new Error("A photo is gone");

    return photo;
  });

/**
 * Waits until every photo of the timeline is read and every video has its copy, and answers the
 * timeline as it is from then on. One read before that may still show a changed photo as it was.
 */
const settled = (count: number) =>
  eventually(
    `${String(count)} photos to be read`,
    async () => {
      const photos = await timeline();
      const rows = await stored(photos.map((photo) => photo.id));

      return photos.length === count &&
        photos.every((photo) => photo.state !== "processing") &&
        rows.every((row) => row.batch === null && row.play !== "processing")
        ? Option.some(await timeline())
        : Option.none();
    },
    150_000,
  );

const taken = (path: string, date: string) =>
  tag(path, [
    `-DateTimeOriginal=${date}`,
    "-GPSLatitude=59.9",
    "-GPSLatitudeRef=N",
    "-GPSLongitude=10.7",
    "-GPSLongitudeRef=E",
    "-Make=Lar",
  ]);

/** Tags that say where, when, or with what a picture was taken, or by whom. */
const TELLING = /GPS|Make|Model|Lens|Create|Original|Location|Artist|Comment|Serial|EXIF|XMP/u;

const LIBRARY_PHOTOS = 5;

describe.skipIf(core === undefined || !(await photoToolsAvailable()))(
  "photos on the server and the core",
  () => {
    beforeAll(async () => {
      scope = await run(Scope.make());
      workDir = await makeWorkDir("media-photos-stack-");
      folder = join(workDir, "library", "photos");
      photosDir = join(workDir, "photos state");

      const at = (name: string) => join(folder, name);

      await Disk.makeFolder(at("2021"));
      await cornerPicture(at("2021/beach.jpg"), 1600, 1200);
      await heif(at("2021/beach.jpg"), at("2021/phone.heic"));
      await rawWith(at("camera.dng"), [at("2021/beach.jpg")], 1);
      await taken(at("2021/beach.jpg"), "2021:06:05 14:03:02");
      await taken(at("2021/phone.heic"), "2021:06:20 09:00:00");
      await cornerPicture(at("Screenshot 2022-03-04 10-11-12.png"), 800, 600);
      await redHlgVideo(at("VID_20220305_101112.mp4"), {});

      admin = await personIn(scope, "admin");

      server = await startCoreServer(scope, {
        serviceKey: await issueServiceKey(),
        libraryRoot: join(workDir, "library"),
        workDir: join(workDir, "server"),
        env: { PHOTOS_DIR: photosDir },
      });

      const created = await run(
        admin.platform.core.libraries.create({
          name: "Stack photos",
          kind: "photos",
          folders: [folder],
        }),
      );

      libraryId = Option.some(created.libraryId);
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

    it("fills a library with dated photos, their pictures, and month counts", async () => {
      const photos = await settled(LIBRARY_PHOTOS);

      expect(photos.map((photo) => photo.state)).toEqual(photos.map(() => "ready"));
      expect(photos.every((photo) => photo.blur !== null && photo.width !== null)).toBe(true);

      const dated = photos.map((photo) => new Date(photo.takenAt).toISOString().slice(0, 19));

      expect(dated).toEqual(
        expect.arrayContaining([
          "2022-03-05T10:11:12",
          "2022-03-04T10:11:12",
          "2021-06-20T09:00:00",
          "2021-06-05T14:03:02",
        ]),
      );

      const months = await run(admin.platform.photos.timeline.months({ shelf: "timeline" }));

      expect(months).toEqual(
        expect.arrayContaining([
          { month: "2022-03", count: 2 },
          { month: "2021-06", count: 2 },
        ]),
      );
      expect(months.reduce((sum, month) => sum + month.count, 0)).toBe(LIBRARY_PHOTOS);
    }, 180_000);

    it("keeps no metadata in what it made of them", async () => {
      const photos = await timeline();

      await Promise.all(
        photos.map(async ({ id, version, kind }) => {
          const made = join(photosDir, versionFolder(id, version ?? ""));
          const pictures = [DERIVED_FILES.preview, DERIVED_FILES.thumb];
          const videos = kind === "video" ? [DERIVED_FILES.play] : [];

          expect(await Disk.namesIn(made)).toEqual(
            [...videos, ...pictures].toSorted((left, right) => (left < right ? -1 : 1)),
          );

          const tags = await Promise.all(pictures.map((file) => tagsIn(join(made, file))));

          expect(tags.flat().filter((name) => TELLING.test(name))).toEqual([]);

          const facts = await Promise.all(videos.map((file) => videoFacts(join(made, file))));

          expect(facts).toMatchObject(
            videos.map(() => ({ codecs: ["h264"], tags: [], startsWithIndex: true })),
          );
        }),
      );
    }, 60_000);

    it("reads nothing again on a scan that finds nothing new", async () => {
      expect(await scanNow()).toMatchObject({
        status: "succeeded",
        message: "5 files, 0 added, 0 to read, 0 missing",
      });
    }, 150_000);

    it("hides a photo whose file is gone, and shows it as it was once the file is back", async () => {
      const before = await timeline();
      const file = join(folder, "2021", "beach.jpg");
      const away = join(workDir, "beach.jpg");

      await Disk.moveTo(file, away);
      expect(await scanNow()).toMatchObject({ status: "succeeded" });
      expect(await timeline()).toHaveLength(LIBRARY_PHOTOS - 1);

      await Disk.moveTo(away, file);
      expect(await scanNow()).toMatchObject({ status: "succeeded" });
      expect(await timeline()).toEqual(before);
    }, 300_000);

    it("keeps every photo while the folder is empty or gone", async () => {
      const before = await timeline();
      const away = join(workDir, "unmounted");

      await Disk.moveTo(folder, away);

      const gone = await scanNow();

      await Disk.makeFolder(folder);

      const empty = await scanNow();

      expect([gone.status, empty.status]).toEqual(["failed", "failed"]);
      expect(empty.error).toContain("Is the drive mounted?");
      expect(await timeline()).toEqual(before);

      await Disk.moveTo(away, folder);
      expect(await scanNow()).toMatchObject({ message: "5 files, 0 added, 0 to read, 0 missing" });
    }, 300_000);

    it("reads a replaced file into a new version of the same photo", async () => {
      const file = join(folder, "Screenshot 2022-03-04 10-11-12.png");
      const before = await timeline();

      await cornerPicture(join(workDir, "new.png"), 1000, 500);
      await Disk.copyOver(join(workDir, "new.png"), file);
      expect(await scanNow()).toMatchObject({ status: "succeeded" });

      const after = await settled(LIBRARY_PHOTOS);
      const changed = after.filter((photo) => !before.some((one) => one.version === photo.version));

      expect(changed).toMatchObject([{ width: 1000, height: 500, state: "ready" }]);
      expect(before.map((photo) => photo.id)).toContain(changed[0]?.id);
    }, 300_000);

    it("reads a vault's originals, and names them neither to admins nor in the log", async () => {
      const owner = await personIn(scope, "member", "keeper");
      const { userId } = await run(owner.platform.core.auth.sessions.current());
      const vaultId = await runHost("photos/probe:vault", { ownerId: userId }, Schema.String);
      const names = ["IMG_20200102_030405 birthday secret.jpg", "divorce papers secret.jpg"];

      const paths = names.map((name) =>
        join(photosDir, originalPath({ vaultId, uploadId: name, name })),
      );

      const [good = "", bad = ""] = paths;

      await Disk.writeText(good);
      await cornerPicture(good, 640, 480);

      const { size } = await Disk.sizeAndTime(good);

      // As many bytes as the picture, and none of one.
      await Disk.writeZeros(bad, size);

      const photoIds = await runHost(
        "photos/probe:upload",
        { vaultId, names, bytes: size },
        Schema.Array(Schema.String),
      );

      const photos = await eventually(
        "the vault to be read",
        async () => {
          // A photo that failed is tried again without its wait.
          await Promise.all(
            photoIds.map((photoId) =>
              runHost("photos/probe:hurry", { photoId }, Schema.NullOr(Schema.Finite)),
            ),
          );

          const { page } = await run(
            owner.platform.photos.timeline.page({
              shelf: "timeline",
              paginationOpts: { numItems: 50, cursor: null },
            }),
          );

          return page.length === 2 && page.every((photo) => photo.state !== "processing")
            ? Option.some(page)
            : Option.none();
        },
        120_000,
      );

      expect(photos.map((photo) => photo.state).toSorted()).toEqual(["failed", "ready"]);

      const jobs = await run(
        admin.platform.core.jobs.list({ paginationOpts: { numItems: 100, cursor: null } }),
      );

      expect(jobs.page.some((job) => job.kind === "photos.ingest")).toBe(true);
      expect(JSON.stringify(jobs.page)).not.toContain("secret");
      expect(server.logged().join("\n")).not.toContain("secret");
      expect(await timeline()).toHaveLength(LIBRARY_PHOTOS);
    }, 180_000);

    it("reads a file that plays as it is into a copy of the same streams", async () => {
      const clip = join(workDir, "clip.mov");

      await cornerVideo(clip);
      await Disk.moveTo(clip, join(folder, "VID_20220306_101112.mov"));
      await scanNow();

      const video = (await settled(LIBRARY_PHOTOS + 1)).find(
        (photo) => photo.takenAt === Date.UTC(2022, 2, 6, 10, 11, 12),
      );

      if (video === undefined) throw new Error("The video is not on the timeline");

      const facts = await videoFacts(
        join(photosDir, versionFolder(video.id, video.version ?? ""), DERIVED_FILES.play),
      );

      expect(facts).toMatchObject({ codecs: ["h264"], width: 640, height: 360, tags: [] });
    }, 300_000);

    it("shows a Live Photo as one photo, and its clip alone while its still is gone", async () => {
      const still = join(folder, "IMG_7.HEIC");
      const clip = join(folder, "2021", "another name.MOV");
      const away = join(workDir, "still.heic");
      const before = await timeline();
      const known = new Set(before.map(({ id }) => id));

      /** What the timeline shows besides what it did. */
      const added = async () => (await timeline()).filter(({ id }) => !known.has(id));

      const items = async () =>
        (await run(admin.platform.core.libraries.get({ libraryId: library() }))).items ?? 0;

      const counted = await items();

      await livePair(join(workDir, "live.heic"), join(workDir, "live.mov"), crypto.randomUUID());
      await Disk.moveTo(join(workDir, "live.mov"), clip);
      await Disk.moveTo(join(workDir, "live.heic"), still);
      await scanNow();

      const photo = await eventually("the two to be one photo", async () => {
        const [one, ...others] = await added();

        return one?.live === true && others.length === 0 ? Option.some(one) : Option.none();
      });

      const read = await run(admin.platform.photos.assets.get({ photoId: photo.id }));

      expect(read).toMatchObject({
        kind: "image",
        name: "IMG_7.HEIC",
        clip: { name: "another name.MOV" },
      });
      expect(await items()).toBe(counted + 1);

      await Disk.moveTo(still, away);
      await scanNow();
      expect(await added()).toMatchObject([{ id: read.clip?.id, kind: "video", live: false }]);
      expect(await items()).toBe(counted + 1);

      await Disk.moveTo(away, still);
      await scanNow();
      expect(await added()).toEqual([photo]);
      expect(await items()).toBe(counted + 1);
    }, 300_000);
  },
);
