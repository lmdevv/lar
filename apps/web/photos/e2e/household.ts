import { join } from "node:path";

import { originalPath } from "@lar-media/contracts/photos";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { expect } from "@playwright/test";
import { Schema } from "effect";

import { inTurn } from "./harness";
import { startMediaService } from "./media-service";
import { createPerson, runHost, signInClient } from "./people";
import type { Person } from "./people";
import {
  drawPhoto,
  drawVideo,
  makeFolder,
  makeFolders,
  putLivePhoto,
  putPhoto,
  tagPhoto,
} from "./photo-files";
import type { StackEnv } from "./stack-env";

/** The media server with folders of its own for one spec file's photos. */
export interface PhotoServer {
  readonly stack: StackEnv;
  /** Where a library's folders are. */
  readonly root: string;
  readonly photosDir: string;
  /** Stops the server and deletes its files. */
  readonly stop: () => Promise<void>;
}

/**
 * Starts a media server over new empty folders. The core keeps the mark of one photos folder, and
 * a server works on no photo without it, so each new folder gets the same.
 */
export const openPhotoServer = async (stack: StackEnv): Promise<PhotoServer> => {
  const diskId = await runHost(stack, "photos/probe:disk", {}, Schema.String);
  const { root, photosDir, remove } = await makeFolders(diskId);
  const service = await startMediaService(stack, { libraryRoot: root, photosDir });

  return {
    stack,
    root,
    photosDir,
    stop: async () => {
      await service.stop();
      await remove();
    },
  };
};

/** The household library's photos, newest first: each file's name says when it was taken. */
export const LIBRARY_FILES = [
  "IMG_20240718_101500.jpg",
  "IMG_20240717_190000.jpg",
  "VID_20240716_120000.mp4",
  "IMG_20240703_140500.jpg",
  "IMG_20240311_083000.jpg",
  "IMG_20231224_180000.jpg",
] as const;

/** The library's photo that says with what and where it was taken. */
export const TOLD_FILE = "IMG_20240703_140500.jpg";

/** How long the library's video is, in seconds. */
export const VIDEO_SECONDS = 40;

/** Writes the library's files into `folder`. The video is too large to load whole at once. */
const writeLibrary = async (folder: string): Promise<void> => {
  await Promise.all(
    LIBRARY_FILES.map(async (name, index) => {
      const path = join(folder, name);

      if (name.endsWith(".mp4")) await drawVideo(path, VIDEO_SECONDS, 8);
      else await drawPhoto(path, index);
    }),
  );

  await tagPhoto(join(folder, TOLD_FILE), [
    "-DateTimeOriginal=2024:07:03 14:05:00",
    "-OffsetTimeOriginal=+02:00",
    "-Make=Lar",
    "-Model=Camera One",
    "-GPSLatitude=59.91",
    "-GPSLatitudeRef=N",
    "-GPSLongitude=10.75",
    "-GPSLongitudeRef=E",
  ]);
};

/**
 * Makes a change that queues or ends jobs. All jobs of a kind share one row, so the core gives such a
 * change up while others keep that row busy. Nothing of it is stored then, and it is made again.
 */
const inTheQueue = async <Made>(change: () => Promise<Made>, attempts = 10): Promise<Made> => {
  try {
    return await change();
  } catch (cause) {
    if (attempts <= 1 || !String(cause).includes("OptimisticConcurrencyControlFailure")) {
      throw cause;
    }

    await new Promise((resolve) => setTimeout(resolve, 500 * Math.random()));

    return inTheQueue(change, attempts - 1);
  }
};

type LibraryId = Awaited<ReturnType<PlatformSdk["core"]["libraries"]["create"]>>["libraryId"];

/** Someone who made a photo library. */
export interface Manager {
  readonly person: Person;
  readonly libraryId: LibraryId;
}

/** Makes a photo library of generated photos that only its manager may see. */
export const addPhotoLibrary = async (
  { stack, root }: PhotoServer,
  name: string,
): Promise<Manager> => {
  const person = await createPerson(stack, "admin");
  const folder = join(root, name);

  await writeLibrary(folder);

  const platform = await signInClient(stack, person);

  try {
    const { libraryId } = await inTheQueue(() =>
      platform.core.libraries.create({ name, kind: "photos", folders: [folder] }),
    );

    return { person, libraryId };
  } finally {
    await platform.dispose();
  }
};

/** Lets `viewers` see a library, and waits until all of it is read. */
export const shareLibrary = async (
  { stack }: PhotoServer,
  { person, libraryId }: Manager,
  viewers: ReadonlyArray<Person>,
): Promise<void> => {
  const platform = await signInClient(stack, person);

  try {
    await Promise.all(
      viewers.map(async (viewer) =>
        platform.core.permissions.grants.set({
          resource: { type: "library", id: libraryId },
          principal: { kind: "user", userId: await userIdOf(stack, viewer) },
          level: "view",
        }),
      ),
    );

    await waitUntilRead(platform, LIBRARY_FILES.length);
  } finally {
    await platform.dispose();
  }
};

/**
 * Makes `count` photo libraries with nothing in them, which only `person` sees.
 *
 * @returns What takes them off the server.
 */
export const addEmptyLibraries = async (
  { stack, root }: PhotoServer,
  person: Person,
  count: number,
): Promise<() => Promise<void>> => {
  const platform = await signInClient(stack, person);
  const made: Array<LibraryId> = [];

  const remove = async (): Promise<void> => {
    await inTurn(made.length, async (number) => {
      const libraryId = made[number - 1];

      if (libraryId !== undefined) {
        await inTheQueue(() => platform.core.libraries.remove({ libraryId }));
      }
    });

    await platform.dispose();
  };

  try {
    await inTurn(count, async (number) => {
      const folder = join(root, `${person.username}-${number}`);

      await makeFolder(folder);

      const { libraryId } = await inTheQueue(() =>
        platform.core.libraries.create({
          name: `Place ${number}`,
          kind: "photos",
          folders: [folder],
        }),
      );

      made.push(libraryId);
    });
  } catch (cause) {
    await remove();
    throw cause;
  }

  return remove;
};

/** Takes a library off the server, so its scans end with the suite. */
export const removePhotoLibrary = async (
  { stack }: PhotoServer,
  { person, libraryId }: Manager,
): Promise<void> => {
  const platform = await signInClient(stack, person);

  try {
    await inTheQueue(() => platform.core.libraries.remove({ libraryId }));
  } finally {
    await platform.dispose();
  }
};

type UserId = Awaited<ReturnType<PlatformSdk["core"]["auth"]["sessions"]["current"]>>["userId"];

export const userIdOf = async (stack: StackEnv, person: Person): Promise<UserId> => {
  const platform = await signInClient(stack, person);

  try {
    return (await platform.core.auth.sessions.current()).userId;
  } finally {
    await platform.dispose();
  }
};

/** Waits until a person's timeline holds `count` photos, every one read and every video ready. */
const waitUntilRead = async (platform: PlatformSdk, count: number): Promise<void> => {
  await expect
    .poll(
      async () => {
        const { page } = await platform.photos.timeline.page({
          shelf: "timeline",
          paginationOpts: { numItems: 200, cursor: null },
        });

        const videos = await Promise.all(
          page
            .filter(({ kind }) => kind === "video")
            .map(({ id }) => platform.photos.assets.get({ photoId: id })),
        );

        return (
          page.filter(({ state }) => state === "ready").length -
          videos.filter(({ seals }) => seals.play === null).length
        );
      },
      { timeout: 45_000, intervals: [500] },
    )
    .toBe(count);
};

/**
 * Puts generated photos in `person`'s own vault, as an upload leaves them, and waits until the
 * server has read them.
 *
 * @param names - The photos' names, which say when each was taken.
 */
export const fillVault = async (
  { stack, photosDir }: PhotoServer,
  person: Person,
  names: ReadonlyArray<string>,
): Promise<void> => {
  const ownerId = await userIdOf(stack, person);
  const vaultId = await runHost(stack, "photos/probe:vault", { ownerId }, Schema.String);
  const before = await countPhotos(stack, person);

  // The seam names each upload by its file.
  const sizes = await Promise.all(
    names.map((name, index) =>
      putPhoto(
        join(photosDir, originalPath({ vaultId, uploadId: name, name })),
        index,
        index % 2 === 0 ? { width: 1600, height: 1200 } : { width: 1200, height: 1600 },
      ),
    ),
  );

  // One after another, since every upload writes the same counts of the vault.
  await inTurn(names.length, async (number) => {
    const name = names[number - 1] ?? "";
    const bytes = sizes[number - 1] ?? 0;

    await runHost(stack, "photos/probe:upload", { vaultId, names: [name], bytes }, Schema.Unknown);
  });

  const platform = await signInClient(stack, person);

  try {
    await waitUntilRead(platform, before + names.length);
  } finally {
    await platform.dispose();
  }
};

/**
 * Puts a Live Photo in `person`'s own vault, as an upload of its two files leaves them, and waits
 * until it is one photo whose clip has its copy.
 *
 * @param name - The photo's name without its ending, which says when it was taken.
 * @returns Its two originals on the server's disk.
 */
export const addLivePhoto = async (
  { stack, photosDir }: PhotoServer,
  person: Person,
  name: string,
  { index, seconds }: { readonly index: number; readonly seconds: number },
): Promise<{ readonly still: string; readonly clip: string }> => {
  const ownerId = await userIdOf(stack, person);
  const vaultId = await runHost(stack, "photos/probe:vault", { ownerId }, Schema.String);
  const names = { still: `${name}.JPG`, clip: `${name}.MOV` };

  // The seam names each upload by its file.
  const pathOf = (file: string): string =>
    join(photosDir, originalPath({ vaultId, uploadId: file, name: file }));

  const paths = { still: pathOf(names.still), clip: pathOf(names.clip) };
  const sizes = await putLivePhoto(paths, index, seconds);

  await inTurn(2, async (number) => {
    const file = number === 1 ? "clip" : "still";

    await runHost(
      stack,
      "photos/probe:upload",
      { vaultId, names: [names[file]], bytes: sizes[file] },
      Schema.Unknown,
    );
  });

  const platform = await signInClient(stack, person);

  try {
    await expect
      .poll(
        async () => {
          const { page } = await platform.photos.timeline.page({
            shelf: "timeline",
            paginationOpts: { numItems: 200, cursor: null },
          });

          const read = await Promise.all(
            page.map(({ id }) => platform.photos.assets.get({ photoId: id })),
          );

          const photo = read.find((each) => each.seenIn === "place" && each.name === names.still);

          return (photo?.clip?.seals.play ?? null) !== null;
        },
        { timeout: 45_000, intervals: [500] },
      )
      .toBe(true);
  } finally {
    await platform.dispose();
  }

  return paths;
};

/** Adds ready photos to `person`'s own vault, one for each time, that have no files behind them. */
export const seedVault = async (
  stack: StackEnv,
  person: Person,
  times: ReadonlyArray<number>,
): Promise<void> => {
  const ownerId = await userIdOf(stack, person);
  const place = await runHost(stack, "photos/probe:vault", { ownerId }, Schema.String);
  const photos = times.map((takenAt, index) => ({ name: `seeded-${index}.jpg`, takenAt }));

  await runHost(stack, "photos/probe:add", { place, photos }, Schema.Unknown);
};

const countPhotos = async (stack: StackEnv, person: Person): Promise<number> => {
  const platform = await signInClient(stack, person);

  try {
    const months = await platform.photos.timeline.months({ shelf: "timeline" });

    return months.reduce((sum, { count }) => sum + count, 0);
  } finally {
    await platform.dispose();
  }
};
