import { join } from "node:path";

import { describe, expect, layer } from "@effect/vitest";
import { LibraryId, PhotoId, PlaybackSessionId } from "@lar-media/contracts/ids";
import type { PhotoToRead } from "@lar-media/contracts/models/photos";
import { DERIVED_FILES, photoVersion, versionFolder } from "@lar-media/contracts/photos";
import { Bytes, EpochMillis } from "@lar-media/contracts/units";
import { NodeServices } from "@effect/platform-node";
import { Context, Duration, Effect, Exit, Fiber, FileSystem, Scope } from "effect";

import { JobFailed, JobStopped, Settled } from "../core/core-jobs.ts";
import * as MediaConfig from "../media-config.ts";
import * as EncoderSlots from "../playback/encoder-slots.ts";
import * as PhotoFiles from "./photo-files.ts";
import * as PhotoIngestJob from "./photo-ingest-job.ts";
import * as PhotoScanJob from "./photo-scan-job.ts";
import * as PhotoStore from "./photo-store.ts";
import * as PhotoSweepJob from "./photo-sweep-job.ts";
import * as PhotoVideoJob from "./photo-video-job.ts";
import { NoOriginal, openOriginal } from "./photo-work.ts";
import * as Disk from "./testing/disk.ts";
import { type CoreState, emptyCore, runJob, servicesWith } from "./testing/photo-core.ts";
import {
  cornerPicture,
  cornerVideo,
  livePair,
  photoToolsAvailable,
  redHlgVideo,
  tag,
  tagsIn,
  playedStreams,
  rawWith,
  videoFacts,
} from "./testing/photo-fixtures.ts";

const available = await photoToolsAvailable();

const TIMEOUT = 60_000;

const BATCH = "0001767225600000-abcd";

/** A library folder, and the photos folder, of one test. */
const newFolders = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "photo-jobs-" }));
  const library = join(root, "library");
  const photos = join(root, "photos");

  yield* fs.makeDirectory(library);

  return { root, library, photos, settings: { LIBRARY_ROOTS: library, PHOTOS_DIR: photos } };
});

type Folders = Effect.Success<typeof newFolders>;

const made = <A>(work: () => Promise<A>): Effect.Effect<A> => Effect.promise(work);

const picture = (path: string) =>
  made(async () => {
    await Disk.writeText(path);
    await cornerPicture(path, 640, 480);
  });

/** What the core asks to be read of the file at `path`, as it is now: a library's unless told. */
const fileToRead = (
  folders: Folders,
  path: string,
  photoId: string,
  asked: Partial<Pick<PhotoToRead, "name" | "source">> = {},
) =>
  made(async (): Promise<PhotoToRead> => {
    const { size, mtimeMs } = await Disk.sizeAndTime(path);

    return {
      photoId: PhotoId.make(photoId),
      name: asked.name ?? path.slice(path.lastIndexOf("/") + 1),
      bytes: Bytes.make(size),
      modifiedAt: EpochMillis.make(Math.floor(mtimeMs)),
      source: asked.source ?? { kind: "file", path, mtimeMs, folders: [folders.library] },
    };
  });

/** A picture in the library of each of `names`, which are their ids too. */
const filesNamed = (folders: Folders, names: ReadonlyArray<string>) =>
  Effect.forEach(names, (name) => {
    const path = join(folders.library, `${name}.jpg`);

    return picture(path).pipe(Effect.andThen(fileToRead(folders, path, name)));
  });

const ingest = Effect.fnUntraced(function* (
  folders: Folders,
  state: CoreState,
  options: Options = {},
) {
  return yield* runJob(
    PhotoIngestJob.handler,
    {
      kind: "photos.ingest",
      batch: BATCH,
      photoIds: state.toRead.map((photo) => photo.photoId),
      libraryId: null,
    },
    state,
    yield* servicesWith({ ...folders.settings, ...options.settings }),
    options.attempt,
  );
});

interface Options {
  readonly attempt?: number;
  readonly settings?: Readonly<Record<string, string>>;
}

const outcomesOf = (state: CoreState) =>
  Object.fromEntries(state.readings.map(({ photoId, reading }) => [photoId, reading.outcome]));

const versionsOf = (folders: Folders, photoId: string) =>
  made(() => Disk.namesIn(folders.photos, "derived", photoId));

const inVersion = (folders: Folders, photoId: string, attempt: number, file: string) =>
  join(folders.photos, versionFolder(photoId, photoVersion(BATCH, attempt)), file);

/**
 * An ffmpeg that runs `lines` of shell for each of its arguments, `$arg`, before the real one. `$file`
 * is the file that argument opens.
 */
const ffmpegThat = Effect.fnUntraced(function* (folders: Folders, lines: string) {
  const path = join(folders.root, "ffmpeg");
  const real = process.env["FFMPEG_PATH"] ?? "ffmpeg";

  yield* made(() =>
    Disk.writeScript(
      path,
      `#!/bin/sh\nfor arg; do file=$(readlink -f -- "$arg"); ${lines}; done\nexec ${real} "$@"\n`,
    ),
  );

  return { FFMPEG_PATH: path };
});

/** Shell that puts a link to `target` in place of the file at `path`, once. */
const swapFor = (path: string, target: string): string =>
  `[ -L ${path} ] || { mv ${path} ${path}.own; ln -s ${target} ${path}; }`;

const scan = Effect.fnUntraced(function* (
  folders: Pick<Folders, "settings">,
  state: CoreState,
  mode?: "full",
) {
  const libraryId = LibraryId.make("library1");

  return yield* runJob(
    PhotoScanJob.handler,
    mode === undefined
      ? { kind: "photos.scan", libraryId }
      : { kind: "photos.scan", libraryId, mode },
    state,
    yield* servicesWith(folders.settings),
  );
});

/** What the core knows of the file at `path`, with `changes` to what is on disk now. */
const known = (
  path: string,
  changes: {
    bytes?: number;
    mtimeMs?: number;
    missing?: boolean;
    unread?: boolean;
    denied?: boolean;
  } = {},
) =>
  made(async () => {
    const { size, mtimeMs } = await Disk.sizeAndTime(path).catch(() => ({ size: 1, mtimeMs: 1 }));

    return {
      path,
      bytes: Bytes.make(changes.bytes ?? size),
      mtimeMs: changes.mtimeMs ?? mtimeMs,
      missing: changes.missing ?? false,
      unread: changes.unread ?? false,
      denied: changes.denied ?? false,
    };
  });

const pathsOf = (state: CoreState) =>
  state.upserted
    .flatMap(({ files }) => files.map((file) => file.path))
    .toSorted((left, right) => (left < right ? -1 : 1));

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  describe.skipIf(!available)("photos.ingest", { timeout: TIMEOUT }, () => {
    it.effect("reads a library's photos into a folder of their own version, without metadata", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const path = join(folders.library, "trip", "beach.jpg");

        yield* picture(path);
        yield* made(() =>
          tag(path, [
            "-DateTimeOriginal=2021:06:05 14:03:02",
            "-GPSLatitude=59.9",
            "-GPSLatitudeRef=N",
            "-GPSLongitude=10.7",
            "-GPSLongitudeRef=E",
            "-Make=Lar",
          ]),
        );

        const state = { ...emptyCore(), toRead: [yield* fileToRead(folders, path, "p1")] };

        expect(yield* ingest(folders, state)).toBe("Read 1 of 1");
        expect(state.readings).toMatchObject([
          {
            photoId: "p1",
            reading: {
              outcome: "ready",
              facts: {
                kind: "image",
                takenAt: Date.UTC(2021, 5, 5, 14, 3, 2),
                takenFrom: "exif",
                width: 640,
                height: 480,
                camera: { make: "Lar" },
                position: { lat: 59.9, lng: 10.7 },
              },
            },
          },
        ]);

        const pictures = [DERIVED_FILES.preview, DERIVED_FILES.thumb];

        const tags = yield* Effect.forEach(pictures, (file) =>
          made(() => tagsIn(inVersion(folders, "p1", 1, file))),
        );

        for (const found of tags) {
          expect(found.filter((name) => /EXIF|XMP|GPS|IPTC|Comment/u.test(name))).toEqual([]);
        }
      }),
    );

    it.effect("tells the core the id that the two files of a Live Photo share", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const liveId = "11111111-2222-3333-4444-555555555555";

        const [still, clip, plain] = [
          join(folders.library, "a.heic"),
          join(folders.library, "b.mov"),
          join(folders.library, "a.jpg"),
        ];

        yield* made(() => livePair(still, clip, liveId));
        yield* picture(plain);

        const state = {
          ...emptyCore(),
          toRead: yield* Effect.all([
            fileToRead(folders, still, "still"),
            fileToRead(folders, clip, "clip"),
            fileToRead(folders, plain, "plain"),
          ]),
        };

        yield* ingest(folders, state);

        expect(
          Object.fromEntries(
            state.readings.map(({ photoId, reading }) => [
              photoId,
              reading.outcome === "ready" ? reading.facts.liveId : reading.outcome,
            ]),
          ),
        ).toEqual({ still: liveId, clip: liveId, plain: null });
      }),
    );

    it.effect("reads the rest of a batch beside a file that is no photo", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const good = join(folders.library, "a.jpg");
        const bad = join(folders.library, "b.jpg");
        const last = join(folders.library, "c.png");

        yield* picture(good);
        yield* picture(last);
        yield* made(() => Disk.writeText(bad, "no photo at all"));

        const state = {
          ...emptyCore(),
          toRead: yield* Effect.all([
            fileToRead(folders, good, "good"),
            fileToRead(folders, bad, "bad"),
            fileToRead(folders, last, "last"),
          ]),
        };

        expect(yield* ingest(folders, state)).toBe("Read 2 of 3");
        expect(outcomesOf(state)).toEqual({ good: "ready", bad: "failed", last: "ready" });
        expect(yield* versionsOf(folders, "bad")).toEqual([]);
      }),
    );

    it.effect("reads a vault's original, and fails one that is gone", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const path = join(folders.photos, "originals", "vault1", "upload1.jpg");

        yield* picture(path);

        const upload = (photoId: string, uploadId: string) =>
          fileToRead(folders, path, photoId, {
            name: "IMG_20200102_030405.JPG",
            source: { kind: "upload", vaultId: "vault1", uploadId },
          });

        const state = {
          ...emptyCore(),
          toRead: yield* Effect.all([upload("here", "upload1"), upload("gone", "upload2")]),
        };

        yield* ingest(folders, state);

        expect(outcomesOf(state)).toEqual({ here: "ready", gone: "failed" });
        expect(state.readings.find((one) => one.photoId === "here")?.reading).toMatchObject({
          facts: { takenAt: Date.UTC(2020, 0, 2, 3, 4, 5), takenFrom: "filename" },
        });
      }),
    );

    it.effect("leaves a file that changed, went away, or lies outside the library to a scan", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const names = ["touched", "gone", "linked", "changing"] as const;

        const photos = yield* filesNamed(folders, names);

        const outside = join(folders.root, "outside.jpg");

        yield* made(async () => {
          await Disk.writeText(join(folders.library, "touched.jpg"), "another file");
          await Disk.remove(join(folders.library, "gone.jpg"));
          await cornerPicture(outside, 640, 480);
          await Disk.remove(join(folders.library, "linked.jpg"));
          await Disk.linkTo(outside, join(folders.library, "linked.jpg"));
        });

        const linked = yield* fileToRead(folders, join(folders.library, "linked.jpg"), "linked");

        const state = {
          ...emptyCore(),
          toRead: photos.map((photo) => (photo.photoId === "linked" ? linked : photo)),
        };

        const settings = yield* ffmpegThat(
          folders,
          'case "$file" in */changing.jpg) echo more >> "$file";; esac',
        );

        yield* ingest(folders, state, { settings });

        expect(outcomesOf(state)).toEqual({
          touched: "left",
          gone: "left",
          linked: "left",
          changing: "left",
        });
        expect(yield* versionsOf(folders, "changing")).toEqual([]);
      }),
    );

    it.effect("reads the file it checked, though a link takes its place meanwhile", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const path = join(folders.library, "mine.jpg");
        const secret = join(folders.photos, "originals", "vault1", "upload1.jpg");

        yield* picture(path);
        yield* made(async () => {
          await Disk.writeText(secret);
          await cornerPicture(secret, 200, 1000);
        });

        const state = { ...emptyCore(), toRead: [yield* fileToRead(folders, path, "p1")] };
        const settings = yield* ffmpegThat(folders, swapFor(path, secret));

        yield* ingest(folders, state, { settings });

        expect(yield* made(() => Disk.whereIs(path))).toBe(secret);
        expect(state.readings).toMatchObject([
          { photoId: "p1", reading: { outcome: "ready", facts: { width: 640, height: 480 } } },
        ]);
      }),
    );

    it.effect("says which file it has no permission to read, and reads the rest", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const closed = join(folders.library, "closed.jpg");
        const fine = join(folders.library, "fine.jpg");

        yield* picture(closed);
        yield* picture(fine);
        yield* made(() => Disk.setMode(closed, 0));

        const state = {
          ...emptyCore(),
          toRead: [
            yield* fileToRead(folders, closed, "closed"),
            yield* fileToRead(folders, fine, "fine"),
          ],
        };

        expect(yield* ingest(folders, state)).toBe(
          "Read 1 of 2, 1 that Lar has no permission to read",
        );
        expect(outcomesOf(state)).toEqual({ closed: "denied", fine: "ready" });
      }),
    );

    it.effect("reads below a folder it may enter but not list", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const path = join(folders.library, "a.jpg");

        yield* picture(path);

        const state = { ...emptyCore(), toRead: [yield* fileToRead(folders, path, "p1")] };

        yield* made(() => Disk.setMode(folders.root, 0o311));
        yield* ingest(folders, state, { settings: { LIBRARY_ROOTS: folders.root } }).pipe(
          Effect.ensuring(made(() => Disk.setMode(folders.root, 0o755))),
        );

        expect(outcomesOf(state)).toEqual({ p1: "ready" });
      }),
    );

    it.effect("refuses a named pipe at once, and waits for no writer", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const path = join(folders.library, "pipe.jpg");

        yield* made(() => Disk.makePipe(path));

        const photo = yield* fileToRead(folders, path, "p1");
        const services = yield* servicesWith(folders.settings);

        yield* Effect.forkChild(
          Effect.delay(
            made(() => Disk.releasePipe(path)),
            "2 seconds",
          ),
        );

        const [waited, refused] = yield* openOriginal(
          photo,
          Context.get(services, PhotoStore.Service),
          Context.get(services, MediaConfig.Service),
        ).pipe(Effect.scoped, Effect.flip, Effect.timed);

        expect(refused).toEqual(new NoOriginal({ reason: "moved" }));
        expect(Duration.toMillis(waited)).toBeLessThan(1000);
      }),
    );

    it.effect("tells a RAW file from a TIFF by the photo's name", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const path = join(folders.library, "DSC_0001.NEF");
        const jpeg = join(folders.root, "embedded.jpg");

        yield* picture(jpeg);
        yield* made(() => rawWith(path, [jpeg], 1, "nef"));

        const state = { ...emptyCore(), toRead: [yield* fileToRead(folders, path, "p1")] };

        yield* ingest(folders, state);

        expect(state.readings).toMatchObject([
          { reading: { outcome: "ready", facts: { width: 640, height: 480 } } },
        ]);
      }),
    );

    it.effect("reads the rest of a batch when a photo's tool breaks, or is stopped", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const toRead = yield* filesNamed(folders, ["broken", "killed", "good"]);

        const settings = yield* ffmpegThat(
          folders,
          'case "$file" in */broken.jpg) exit 1;; */killed.jpg) kill -9 $$;; esac',
        );

        const state = { ...emptyCore(), toRead };

        expect(yield* ingest(folders, state, { settings })).toBe("Read 1 of 3");
        expect(outcomesOf(state)).toEqual({ broken: "failed", killed: "failed", good: "ready" });
        expect(state.held).toBe(0);
      }),
    );

    // Both are stuck. Beside a photo that can be read, the limit would have to be longer than a slow
    // machine takes to read it.
    it.effect("goes on with the batch when a photo's tool runs out of time", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const toRead = yield* filesNamed(folders, ["stuck", "stuck-too"]);
        const settings = yield* ffmpegThat(folders, "exec sleep 60");
        const state = { ...emptyCore(), toRead };
        const limited = { ...settings, PROBE_TIMEOUT_SECONDS: "2" };

        expect(yield* ingest(folders, state, { settings: limited })).toBe("Read 0 of 2");
        expect(outcomesOf(state)).toEqual({ stuck: "failed", "stuck-too": "failed" });
        expect(state.held).toBe(0);
      }),
    );

    it.effect("puts the job back, blaming no photo, when the server cannot read any", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const path = join(folders.library, "a.jpg");

        yield* picture(path);

        const state = { ...emptyCore(), toRead: [yield* fileToRead(folders, path, "p1")] };
        const noFfmpeg = { FFMPEG_PATH: join(folders.root, "no-ffmpeg") };

        expect(yield* ingest(folders, state, { settings: noFfmpeg })).toBeInstanceOf(Settled);

        yield* made(() => Disk.writeText(join(folders.root, "file")));

        const noFolder = { PHOTOS_DIR: join(folders.root, "file", "photos") };

        expect(yield* ingest(folders, state, { settings: noFolder })).toBeInstanceOf(Settled);
        expect(state).toMatchObject({ held: 2, readings: [] });
      }),
    );

    it.effect("counts a try of the photo a server died reading, and of no other", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;

        const toRead = yield* filesNamed(folders, ["first", "deadly", "last"]);

        const left = inVersion(folders, "deadly", 1, ".work-a1/preview.jpg");

        yield* made(() => Disk.writeText(left, "half a picture"));

        const state = { ...emptyCore(), toRead };

        expect(yield* ingest(folders, state, { attempt: 2 })).toBe("Read 2 of 3");
        expect(outcomesOf(state)).toEqual({ first: "ready", deadly: "failed", last: "ready" });
        expect(yield* versionsOf(folders, "deadly")).toEqual([]);
      }),
    );

    it.effect("counts no try of a photo while the core cannot be reached", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;

        const toRead = yield* filesNamed(folders, ["a", "bad"]);

        const settings = yield* ffmpegThat(folders, 'case "$file" in */bad.jpg) exit 1;; esac');

        for (const [photo, attempt] of [
          [toRead[0], 1],
          [toRead[1], 3],
        ] as const) {
          if (photo === undefined) throw new Error("Two photos were made");

          const state: CoreState = { ...emptyCore(), toRead: [photo], unreachable: true };
          const failure = yield* Effect.flip(ingest(folders, state, { attempt, settings }));

          expect(failure).toMatchObject({ retry: true });

          state.unreachable = false;
          yield* ingest(folders, state, { attempt: attempt + 1 });

          expect(outcomesOf(state)).toEqual({ [photo.photoId]: "ready" });
          expect(yield* versionsOf(folders, photo.photoId)).toEqual([
            photoVersion(BATCH, attempt + 1),
          ]);
        }
      }),
    );

    it.effect("counts a try of a photo whose reading broke the job", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const path = join(folders.library, "a.jpg");

        yield* picture(path);

        const services = yield* servicesWith(folders.settings);
        const files = Context.get(services, PhotoFiles.Service);

        const breaking = Context.add(services, PhotoFiles.Service, {
          ...files,
          derive: () => Effect.die(new Error("A defect")),
        });

        const state = { ...emptyCore(), toRead: [yield* fileToRead(folders, path, "p1")] };

        const payload = {
          kind: "photos.ingest",
          batch: BATCH,
          photoIds: [PhotoId.make("p1")],
          libraryId: null,
        } as const;

        yield* runJob(PhotoIngestJob.handler, payload, state, breaking);

        expect(outcomesOf(state)).toEqual({ p1: "failed" });
        expect(yield* versionsOf(folders, "p1")).toEqual([]);
      }),
    );

    it.effect("deletes what an earlier attempt left of photos that wait for it no more", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const shown = photoVersion("0001700000000000-old", 1);
        const later = photoVersion("0001899999999999-new", 1);

        yield* made(async () => {
          await Disk.writeText(inVersion(folders, "p1", 1, ".work-a1/preview.jpg"));
          await Disk.makeFolder(folders.photos, versionFolder("p1", shown));
          await Disk.makeFolder(folders.photos, versionFolder("p1", later));
        });

        const state = { ...emptyCore(), named: [{ photoId: "p1", versions: [shown] }] };

        yield* ingest(folders, state, { attempt: 2 });

        expect(yield* versionsOf(folders, "p1")).toEqual([shown, later]);
      }),
    );

    it.effect("writes nothing into a photo's folder that is a link", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const path = join(folders.library, "a.jpg");

        yield* picture(path);
        yield* made(async () => {
          await Disk.makeFolder(folders.photos, "derived");
          await Disk.linkTo(folders.library, join(folders.photos, "derived", "p1"));
        });

        const state = { ...emptyCore(), toRead: [yield* fileToRead(folders, path, "p1")] };

        yield* ingest(folders, state);

        expect(outcomesOf(state)).toEqual({ p1: "failed" });
        expect(yield* made(() => Disk.namesIn(folders.library))).toEqual(["a.jpg"]);
      }),
    );

    it.effect("stops without a trace once another attempt has its job", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;

        const toRead = yield* filesNamed(folders, ["first", "second"]);

        const state = { ...emptyCore(), toRead, leaseLasts: 1 };

        expect(yield* Effect.flip(ingest(folders, state))).toEqual(
          new JobStopped({ outcome: "lost" }),
        );
        expect(outcomesOf(state)).toEqual({ first: "ready" });
        expect(yield* versionsOf(folders, "second")).toEqual([]);
      }),
    );

    it.effect("deletes what earlier attempts left, but what was ever shown and any later one", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const path = join(folders.library, "a.jpg");
        const shownBy = photoVersion("0001700000000000-old", 1);
        const shownBefore = photoVersion("0001600000000000-old", 1);
        const later = photoVersion("0001899999999999-new", 1);

        yield* picture(path);

        // Whole, as one whose saving the core never answered.
        yield* Effect.forEach([DERIVED_FILES.preview, DERIVED_FILES.thumb], (file) =>
          made(() => Disk.writeText(inVersion(folders, "p1", 1, file))),
        );
        yield* Effect.forEach(
          [
            versionFolder("p1", shownBy),
            versionFolder("p1", shownBefore),
            versionFolder("p1", photoVersion("0001650000000000-old", 1)),
            versionFolder("p1", later),
            versionFolder("deleted", shownBy),
          ],
          (one) => made(() => Disk.makeFolder(folders.photos, one)),
        );

        const state = {
          ...emptyCore(),
          toRead: [yield* fileToRead(folders, path, "p1")],
          named: [{ photoId: "p1", versions: [shownBy, shownBefore] }],
          gone: ["deleted"],
        };

        yield* ingest(folders, state, { attempt: 2 });

        expect(yield* versionsOf(folders, "p1")).toEqual([
          shownBefore,
          shownBy,
          photoVersion(BATCH, 2),
          later,
        ]);
        expect(yield* made(() => Disk.namesIn(folders.photos, "derived"))).toEqual(["p1"]);
      }),
    );
  });

  describe("photos.scan", () => {
    it.effect("tells the core of new, changed, returned, unread, and missing files alone", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const at = (name: string) => join(folders.library, name);

        const files = [
          "new.HEIC",
          "changed.jpg",
          "grown.jpg",
          "back.mov",
          "unread.dng",
          "same.png",
          "notes.txt",
        ];

        yield* made(() => Promise.all(files.map((name) => Disk.writeText(at(name), name))));

        const state = {
          ...emptyCore(),
          folders: [folders.library],
          known: yield* Effect.all([
            known(at("changed.jpg"), { mtimeMs: 5 }),
            known(at("grown.jpg"), { bytes: 5 }),
            known(at("back.mov"), { missing: true }),
            known(at("unread.dng"), { unread: true }),
            known(at("same.png")),
            known(at("lost.jpg")),
            known(at("lost before.jpg"), { missing: true }),
          ]),
        };

        expect(yield* scan(folders, state)).toBe("6 files, 5 added, 5 to read, 1 missing");
        expect(pathsOf(state)).toEqual(
          ["back.mov", "changed.jpg", "grown.jpg", "new.HEIC", "unread.dng"].map(at),
        );
        expect(state.missing).toEqual([[at("lost.jpg")]]);
      }),
    );

    it.effect("asks again for a file it had no permission to read once it can open it", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const at = (name: string) => join(folders.library, name);
        const names = ["back.jpg", "changed.jpg", "closed.jpg", "opened.jpg", "read.jpg"];

        yield* made(() => Promise.all(names.map((name) => Disk.writeText(at(name), name))));

        const state = {
          ...emptyCore(),
          folders: [folders.library],
          known: yield* Effect.all([
            known(at("closed.jpg"), { denied: true }),
            known(at("changed.jpg"), { denied: true, mtimeMs: 5 }),
            known(at("back.jpg"), { denied: true, missing: true }),
            known(at("read.jpg")),
            known(at("opened.jpg"), { denied: true }),
          ]),
        };

        yield* made(() =>
          Promise.all(
            ["back.jpg", "changed.jpg", "closed.jpg", "read.jpg"].map((name) =>
              Disk.setMode(at(name), 0),
            ),
          ),
        );

        // One that a job read before is closed too, and the scan, which does not open it, says nothing.
        expect(yield* scan(folders, state)).toBe(
          "5 files, 3 added, 3 to read, 0 missing, 3 that Lar has no permission to read",
        );
        expect(pathsOf(state)).toEqual(["back.jpg", "changed.jpg", "opened.jpg"].map(at));

        // A full scan has a job read all but the one that is known to be closed.
        state.upserted.length = 0;
        yield* scan(folders, state, "full");
        expect(pathsOf(state)).toEqual(
          ["back.jpg", "changed.jpg", "opened.jpg", "read.jpg"].map(at),
        );
      }),
    );

    it.effect("reads every file again when it is asked for a full scan", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const path = join(folders.library, "same.png");

        yield* made(() => Disk.writeText(path, "same"));

        const state = {
          ...emptyCore(),
          folders: [folders.library],
          known: [yield* known(path)],
        };

        yield* scan(folders, state, "full");

        expect(state.upserted).toMatchObject([{ reread: true, files: [{ path }] }]);
      }),
    );

    it.effect(
      "writes nothing when a folder lists files that it does not let the server look at",
      () =>
        Effect.gen(function* () {
          const folders = yield* newFolders;
          const blocked = join(folders.library, "blocked");
          const path = join(blocked, "still.jpg");

          yield* made(() => Disk.writeText(path, "still here"));
          yield* made(() => Disk.writeText(join(folders.library, "ok.jpg"), "ok"));

          const state = {
            ...emptyCore(),
            folders: [folders.library],
            known: [yield* known(path)],
          };

          yield* made(() => Disk.setMode(blocked, 0o444));

          const failure = yield* Effect.flip(scan(folders, state)).pipe(
            Effect.ensuring(made(() => Disk.setMode(blocked, 0o755))),
          );

          expect(failure).toMatchObject({ retry: true });
          expect(failure.message).toContain("permission denied");
          expect(state).toMatchObject({ upserted: [], missing: [] });
        }),
    );

    it.effect("lists nothing of a folder that holds PHOTOS_DIR, or lies in it", () =>
      Effect.gen(function* () {
        const { root, photos } = yield* newFolders;
        const originals = join(photos, "originals");

        yield* made(async () => {
          await Disk.writeText(join(root, "mine.jpg"));
          await Disk.writeText(join(originals, "vault1", "upload1.jpg"));
          await Disk.linkTo(originals, join(root, "link"));
        });

        const folders = { settings: { LIBRARY_ROOTS: root, PHOTOS_DIR: photos } };

        for (const folder of [root, photos, originals, join(root, "link")]) {
          const state = { ...emptyCore(), folders: [folder] };
          const failure = yield* Effect.flip(scan(folders, state));

          expect(failure).toMatchObject({ retry: false });
          expect(failure.message).toContain("PHOTOS_DIR");
          expect(state.upserted).toEqual([]);
        }
      }),
    );

    it.effect("writes nothing when a folder is empty, gone, or unreadable", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const full = join(folders.library, "full");
        const mounted = join(folders.library, "mounted");

        yield* made(async () => {
          await Disk.makeFolder(mounted);
          await Disk.writeText(join(full, "a.jpg"), "a");
        });

        const state = {
          ...emptyCore(),
          folders: [full, mounted],
          known: [yield* known(join(mounted, "b.jpg"))],
        };

        const empty = yield* Effect.flip(scan(folders, state));

        yield* made(() => Disk.remove(mounted));

        const gone = yield* Effect.flip(scan(folders, state));

        expect(empty).toBeInstanceOf(JobFailed);
        expect(empty).toMatchObject({ retry: false });
        expect(gone).toMatchObject({ retry: true });
        expect(state).toMatchObject({ upserted: [], missing: [] });
      }),
    );
  });

  describe.skipIf(!available)("photos.video", { timeout: TIMEOUT }, () => {
    const VERSION = photoVersion(BATCH, 1);

    /** Asks for the copy of the video at `path`, whose version has its folder. */
    const copy = Effect.fnUntraced(function* (
      folders: Folders,
      path: string,
      settings: Readonly<Record<string, string>> = {},
      source?: PhotoToRead["source"],
    ) {
      const services = yield* servicesWith({ ...folders.settings, ...settings });
      const video = yield* fileToRead(folders, path, "v1", source === undefined ? {} : { source });
      const state: CoreState = { ...emptyCore(), video };
      const folder = join(folders.photos, versionFolder("v1", VERSION));

      yield* made(() => Disk.makeFolder(folder));

      const payload = {
        kind: "photos.video",
        photoId: video.photoId,
        version: VERSION,
        libraryId: null,
      } as const;

      const run = (on: typeof services) => runJob(PhotoVideoJob.handler, payload, state, on);

      return {
        state,
        folder,
        run,
        job: run(services),
        services,
        play: join(folder, DERIVED_FILES.play),
      };
    });

    it.effect("copies H.264 and AAC as they are, and leaves what the camera wrote behind", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const path = join(folders.library, "clip.mov");

        yield* made(() =>
          cornerVideo(path, {
            input: ["-f", "lavfi", "-t", "1", "-i", "sine=r=44100"],
            output: [
              ["-map", "0:a", "-map", "1:v", "-c:a", "aac"],
              ["-metadata", "location=+59.9+010.7/", "-metadata", "com.apple.quicktime.make=Lar"],
              ["-metadata", "creation_time=2021-06-05T14:03:02Z", "-timecode", "01:00:00:00"],
              ["-metadata:s:v", "handler_name=Lar camera", "-movflags", "use_metadata_tags"],
            ].flat(),
          }),
        );

        const { state, folder, job, play } = yield* copy(folders, path);

        yield* job;

        expect(state.settled).toEqual(["made"]);
        expect(yield* made(() => Disk.namesIn(folder))).toEqual([DERIVED_FILES.play]);

        const facts = yield* made(() => videoFacts(play));

        expect(yield* made(() => playedStreams(play))).toEqual(
          yield* made(() => playedStreams(path)),
        );

        expect(facts).toMatchObject({
          codecs: ["h264", "aac"],
          tags: [],
          startsWithIndex: true,
        });
        expect(JSON.stringify(facts)).not.toContain("Lar");
      }),
    );

    it.effect("copies the file it checked, though a link takes its place meanwhile", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const path = join(folders.library, "mine.mp4");
        const secret = join(folders.photos, "originals", "vault1", "upload1.mp4");

        yield* made(async () => {
          await cornerVideo(path);
          await Disk.writeText(secret);
          await redHlgVideo(secret, {});
        });

        const settings = yield* ffmpegThat(folders, swapFor(path, secret));
        const { state, job, play } = yield* copy(folders, path, settings);

        yield* job;

        expect(state.settled).toEqual(["made"]);
        expect(yield* made(() => Disk.whereIs(path))).toBe(secret);
        expect(yield* made(() => videoFacts(play))).toMatchObject({ width: 640, height: 360 });
      }),
    );

    it.effect(
      "leaves a video whose file changed or went away, denies a closed one, and fails a vault's",
      () =>
        Effect.gen(function* () {
          const folders = yield* newFolders;
          const gone = join(folders.library, "gone.mp4");
          const changing = join(folders.library, "changing.mp4");
          const vault = join(folders.photos, "originals", "vault1", "upload1.mp4");

          yield* made(async () => {
            await Promise.all([gone, changing].map((path) => cornerVideo(path)));
            await Disk.writeText(vault);
          });

          const settings = yield* ffmpegThat(
            folders,
            'case "$file" in */changing.mp4) echo more >> "$file";; esac',
          );

          const closed = join(folders.library, "closed.mp4");

          yield* made(() => cornerVideo(closed));

          const denied = yield* copy(folders, closed);
          const missing = yield* copy(folders, gone);
          const changed = yield* copy(folders, changing, settings);

          const deleted = yield* copy(
            folders,
            vault,
            {},
            {
              kind: "upload",
              vaultId: "vault1",
              uploadId: "upload1",
            },
          );

          yield* made(() => Promise.all([gone, vault].map(Disk.remove)));
          yield* made(() => Disk.setMode(closed, 0));
          yield* denied.job;
          yield* missing.job;
          yield* changed.job;
          yield* deleted.job;

          expect(denied.state).toMatchObject({ settled: ["denied"], held: 0 });
          expect(missing.state).toMatchObject({ settled: ["left"], held: 0 });
          expect(changed.state).toMatchObject({ settled: ["left"], held: 0 });
          expect(deleted.state).toMatchObject({ settled: ["failed"], held: 0 });
          expect(yield* made(() => Disk.namesIn(changed.folder))).toEqual([]);
        }),
    );

    it.effect("puts off a video that is too large for the disk, and blames nothing", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const path = join(folders.library, "clip.mp4");

        yield* made(() => cornerVideo(path));

        const { state, run, services } = yield* copy(folders, path);

        // Room for a video a byte smaller than this one.
        const small = Context.add(services, PhotoStore.Service, {
          ...Context.get(services, PhotoStore.Service),
          hasRoom: (bytes = 0) => Effect.succeed(bytes < (state.video?.bytes ?? 0)),
        });

        yield* run(small);

        expect(state).toMatchObject({ settled: ["no-room"], held: 0 });
      }),
    );

    it.effect("encodes the rest upright within 1080p, and HDR as SDR", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const path = join(folders.library, "hdr.mp4");

        yield* made(() => redHlgVideo(path, {}));

        const { state, job, play } = yield* copy(folders, path);

        yield* job;

        expect(state.settled).toEqual(["made"]);
        expect(yield* made(() => videoFacts(play))).toMatchObject({
          codecs: ["h264"],
          pixels: "yuv420p",
          range: "tv",
          transfer: "bt709",
          width: 320,
          height: 240,
        });
      }),
    );

    it.effect("turns and shrinks a tall 4K video of a codec browsers may not play", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const path = join(folders.library, "tall.mkv");
        const flat = join(folders.root, "flat.mp4");

        yield* made(async () => {
          await cornerVideo(flat, {
            output: ["-c:v", "libx265", "-vf", "scale=3840:2160", "-frames:v", "3"].concat([
              "-x265-params",
              "log-level=error",
            ]),
          });
          await cornerVideo(path, {
            input: ["-display_rotation", "90", "-i", flat],
            output: ["-map", "0:v"],
          });
        });

        const { state, job, play } = yield* copy(folders, path);

        yield* job;

        expect(state.settled).toEqual(["made"]);
        expect(yield* made(() => videoFacts(play))).toMatchObject({ width: 1080, height: 1920 });
      }),
    );

    it.effect("gives its encoder to a stream, and starts over once that ends", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const path = join(folders.library, "hdr.mp4");

        yield* made(() => redHlgVideo(path, {}));

        const waiting = join(folders.root, "encoding");

        // Waits in its first run, so that the stream finds it encoding.
        const settings = yield* ffmpegThat(
          folders,
          `case "$arg" in */.play-*) [ -e ${waiting} ] || { touch ${waiting}; exec sleep 60; };; esac`,
        );

        const { state, job, services } = yield* copy(folders, path, {
          ...settings,
          MAX_CONCURRENT_TRANSCODES: "1",
        });

        const encoders = Context.get(services, EncoderSlots.Transcodes);
        const fs = yield* FileSystem.FileSystem;
        const running = yield* Effect.forkChild(job);

        while (!(yield* fs.exists(waiting))) yield* Effect.sleep("20 millis");

        const stream = yield* Scope.make();

        const slot = yield* encoders.household(stream, {
          sessionId: PlaybackSessionId.make("stream"),
          ticket: 1,
        });

        yield* slot.ready;
        expect(state.settled).toEqual([]);

        yield* Scope.close(stream, Exit.void);
        yield* Fiber.join(running);

        expect(state.settled).toEqual(["made"]);
      }),
    );

    it.effect("writes and deletes nothing through a version's folder that is a link", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const path = join(folders.library, "clip.mp4");

        yield* made(() => cornerVideo(path));

        const { state, folder, job } = yield* copy(folders, path);
        const theirs = [".play-family.mp4", DERIVED_FILES.play];

        yield* made(async () => {
          await Disk.remove(folder);
          await Disk.linkTo(folders.library, folder);
          await Promise.all(
            theirs.map((name) => Disk.writeText(join(folders.library, name), "theirs")),
          );
        });

        const before = yield* made(() => Disk.namesIn(folders.library));

        yield* job;

        const sizes = yield* made(() =>
          Promise.all(theirs.map((name) => Disk.sizeAndTime(join(folders.library, name)))),
        );

        expect(state).toMatchObject({ settled: ["failed"], held: 0 });
        expect(yield* made(() => Disk.namesIn(folders.library))).toEqual(before);
        expect(sizes.map(({ size }) => size)).toEqual([6, 6]);
      }),
    );

    it.effect("counts a try of a video that a server died copying", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const path = join(folders.library, "clip.mp4");

        yield* made(() => cornerVideo(path));

        const { state, folder, job } = yield* copy(folders, path);

        yield* made(() => Disk.writeText(join(folder, ".play-0-job0.mp4"), "left by a crash"));
        yield* job;

        expect(state.settled).toEqual(["failed"]);
        expect(yield* made(() => Disk.namesIn(folder))).toEqual([]);
      }),
    );

    it.effect("fails a video that cannot be copied, and blames none while no tool starts", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const path = join(folders.library, "clip.mp4");

        yield* made(() => Disk.writeText(path, "no video"));

        const broken = yield* copy(folders, path);

        yield* broken.job;
        yield* made(() => redHlgVideo(path, {}));

        const settings = yield* ffmpegThat(folders, 'case "$arg" in */.play-*) kill -9 $$;; esac');
        const killed = yield* copy(folders, path, settings);

        yield* killed.job;

        const unable = yield* copy(folders, path, { FFMPEG_PATH: join(folders.root, "no-ffmpeg") });

        yield* unable.job;

        expect(broken.state).toMatchObject({ settled: ["failed"], held: 0 });
        expect(killed.state).toMatchObject({ settled: ["failed"], held: 0 });
        expect(unable.state).toMatchObject({ settled: [], held: 1 });
      }),
    );
  });

  describe("a photos folder that is not the server's", () => {
    it.effect("has its jobs wait, and nothing written, deleted, or counted as a try", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const path = join(folders.library, "beach.jpg");

        yield* picture(path);
        yield* made(() => Disk.makeFolder(folders.photos));

        const waiting: CoreState = {
          ...emptyCore(),
          diskId: "the mark of a disk that is not mounted",
          toRead: [yield* fileToRead(folders, path, "p1")],
          video: yield* fileToRead(folders, path, "p1"),
          garbage: [[{ id: "g1", path: "originals/vault1/u1.jpg" }]],
        };

        yield* ingest(folders, waiting);
        expect(waiting).toMatchObject({ held: 1, readings: [] });

        const services = yield* servicesWith(folders.settings);

        const video = {
          kind: "photos.video" as const,
          photoId: PhotoId.make("p1"),
          version: photoVersion(BATCH, 1),
          libraryId: null,
        };

        yield* runJob(PhotoVideoJob.handler, video, waiting, services);
        expect(waiting).toMatchObject({ held: 2, settled: [] });

        const swept = yield* runJob(
          PhotoSweepJob.handler,
          { kind: "photos.sweep" },
          waiting,
          services,
        ).pipe(Effect.flip);

        expect(swept).toMatchObject({
          message:
            "The server's photos folder is not the one it keeps photos in. Is its disk mounted?",
          retry: false,
        });
        expect(waiting).toMatchObject({ dueAsked: 0, removed: [] });
        expect(yield* made(() => Disk.namesIn(folders.photos))).toEqual([]);
      }),
    );

    it.effect("has nothing said of photos and files on a disk that goes away meanwhile", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const path = join(folders.library, "beach.jpg");
        const original = "originals/vault1/u1.jpg";
        const version = photoVersion(BATCH, 1);

        yield* picture(path);
        yield* made(() => Disk.writeText(join(folders.photos, original)));

        const unmount = made(async () => {
          await Disk.moveTo(folders.photos, `${folders.photos} disk`);
          await Disk.makeFolder(folders.photos);
        });

        const mount = made(async () => {
          await Disk.remove(folders.photos);
          await Disk.moveTo(`${folders.photos} disk`, folders.photos);
        });

        const vault = { kind: "upload" as const, uploadId: "u1", vaultId: "vault1" };

        const state: CoreState = {
          ...emptyCore(),
          toRead: [
            yield* fileToRead(folders, path, "p1"),
            yield* fileToRead(folders, path, "p2", { source: vault }),
          ],
          video: yield* fileToRead(folders, path, "p2", { source: vault }),
        };

        const services = yield* servicesWith(folders.settings);
        const video = { photoId: PhotoId.make("p2"), version, libraryId: null };

        const sweep = (garbage: CoreState["garbage"]) => {
          state.garbage = garbage;

          return runJob(PhotoSweepJob.handler, { kind: "photos.sweep" }, state, services);
        };

        /** Has the disk go before the core is asked for `asked` for the `turn`th time. */
        const goesAt = (asked: Parameters<CoreState["before"]>[0], turn = 1) => {
          let left = turn;

          state.before = (what) => {
            if (what === asked) left -= 1;

            return what === asked && left === 0 ? unmount : Effect.void;
          };
        };

        // The first use marks the folder.
        yield* sweep([]);

        goesAt("photos");
        yield* ingest(folders, state);
        yield* mount;
        goesAt("video");
        yield* runJob(PhotoVideoJob.handler, { kind: "photos.video", ...video }, state, services);
        yield* mount;

        expect(state).toMatchObject({ held: 2, readings: [], settled: [] });

        const [first, last] = [
          { id: "g1", path: "derived/p9" },
          { id: "g2", path: original },
        ];

        // Another folder is there by the second page, with a file of the same name.
        goesAt("garbage", 2);
        yield* sweep([[first], [last]]).pipe(Effect.flip);
        yield* made(() => Disk.writeText(join(folders.photos, original)));
        yield* sweep([[last]]).pipe(Effect.flip);
        expect(yield* made(() => Disk.namesIn(folders.photos, "originals", "vault1"))).toHaveLength(
          1,
        );
        yield* mount;

        // Nor is a file off the list when the disk is gone once it was looked for.
        goesAt("mark", 3);
        yield* sweep([[last]]).pipe(Effect.flip);
        yield* mount;
        expect(state.removed).toEqual(["g1"]);

        yield* sweep([[last]]);
        expect(state.removed).toEqual(["g1", "g2"]);
        expect(yield* made(() => Disk.namesIn(folders.photos, "originals"))).toEqual([]);
      }),
    );
  });

  describe("photos.sweep", () => {
    it.effect("deletes what is unused, and refuses every path that is no photo's or upload's", () =>
      Effect.gen(function* () {
        const folders = yield* newFolders;
        const outside = join(folders.root, "outside");

        yield* made(async () => {
          await Disk.makeFolder(folders.photos, "derived", "p1", "v1");
          await Disk.makeFolder(folders.photos, "derived", "p1", "v2");
          await Disk.writeText(join(folders.photos, "originals", "vault1", "u1.jpg"));
          await Disk.writeText(join(folders.photos, "originals", "vault1", "u2.jpg"));
          await Disk.writeText(join(folders.photos, "originals", "vault2", "u3.jpg"));
          await Disk.writeText(join(folders.photos, "incoming", "u4.part"));
          await Disk.writeText(join(outside, "v1", "u5.jpg"));
          await Disk.linkTo(join(outside, "v1"), join(folders.photos, "originals", "linked"));
          await Disk.linkTo(outside, join(folders.photos, "derived", "linked"));
        });

        const paths = {
          unused: "derived/p1/v1",
          absent: "derived/p9",
          up: "derived/../originals",
          all: "derived",
          absolute: outside,
          vault: "originals/vault1",
          linked: "derived/linked/v1",
          linkedVault: "originals/linked/u5.jpg",
          original: "originals/vault1/u1.jpg",
          lastOriginal: "originals/vault2/u3.jpg",
          noOriginal: "originals/vault3/u9.jpg",
          part: "incoming/u4.part",
        };

        const state = {
          ...emptyCore(),
          garbage: [Object.entries(paths).map(([id, path]) => ({ id, path }))],
        };

        const failure = yield* runJob(
          PhotoSweepJob.handler,
          { kind: "photos.sweep" },
          state,
          yield* servicesWith(folders.settings),
        ).pipe(Effect.flip);

        expect(failure).toMatchObject({
          message: "Deleted 6 unused files and folders; 6 could not be deleted",
          retry: false,
        });
        expect(state.removed).toEqual([
          "unused",
          "absent",
          "original",
          "lastOriginal",
          "noOriginal",
          "part",
        ]);
        expect(yield* versionsOf(folders, "p1")).toEqual(["v2"]);
        expect(yield* made(() => Disk.namesIn(outside))).toEqual(["v1"]);
        expect(yield* made(() => Disk.namesIn(outside, "v1"))).toEqual(["u5.jpg"]);
        expect(yield* made(() => Disk.namesIn(folders.photos, "originals"))).toEqual([
          "linked",
          "vault1",
        ]);
        expect(yield* made(() => Disk.namesIn(folders.photos, "originals", "vault1"))).toEqual([
          "u2.jpg",
        ]);
        expect(yield* made(() => Disk.namesIn(folders.photos, "incoming"))).toEqual([]);
      }),
    );
  });
});
