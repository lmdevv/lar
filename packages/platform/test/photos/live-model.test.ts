import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { inOrder } from "../../convex/core/lib/inOrder";
import { member, sharedAdmin } from "../devices";
import type { Member } from "../devices";
import { refusal, unique } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import type { CoreStack } from "../stack-env";
import {
  addPhotos,
  dropFrom,
  filesOf,
  flip,
  idsOf,
  makeLibrary,
  makeVault,
  readAs,
  tallyOf,
  timelinePage,
} from "./seed";
import type { PlaceId } from "./seed";

/**
 * Live Photos after random orders of everything that happens to their files, against a plain model
 * that pairs up all files anew after each step: every file is shown once, by itself or by the photo
 * whose clip it is, and counted once.
 */

const stack = coreStackFromEnvFile();

const JULY = Date.UTC(2024, 6, 1);

const BYTES = 1000;

/** Of a full-size photo, of its clip, and of the copies of each that a phone shares. */
const SIZES = {
  still: { width: 4032, height: 3024 },
  // On its side, of the same size as the clip's copy is wide.
  sharedStill: { width: 1536, height: 2048 },
  clip: { width: 1920, height: 1440 },
  sharedClip: { width: 960, height: 720 },
} as const;

type Size = keyof typeof SIZES;

type Shelf = "timeline" | "archive" | "trash";

/** What happens to one file: the `at`th there is, counted past the last from the first again. */
type Step =
  | {
      readonly kind: "add";
      readonly file: "image" | "video";
      readonly name: number;
      readonly size: Size;
      readonly liveId: string | null;
    }
  | {
      readonly kind:
        | "read"
        | "unread"
        | "archive"
        | "unarchive"
        | "trash"
        | "restore"
        | "drop"
        | "flip";
      readonly at: number;
    };

/** A file as the model has it. */
interface File {
  readonly id: Id<"photos">;
  readonly name: string;
  readonly kind: "image" | "video";
  readonly size: Size;
  /** What its file says, which is known once it is read. */
  readonly writes: string | null;
  readonly isRead: boolean;
  /** Where it is by itself; for a clip, where it was before. */
  readonly shelf: Shelf | "missing";
  /** The photo whose clip it is. */
  readonly of: Id<"photos"> | null;
}

const pixels = ({ size }: File): number => SIZES[size].width * SIZES[size].height;

/** The files in the order they are paired up in, wherever each is. */
const inTurn = (files: ReadonlyArray<File>): ReadonlyArray<File> =>
  files.toSorted((one, other) => pixels(other) - pixels(one) || (one.name < other.name ? -1 : 1));

/** The photo that is to show each clip. */
const pairs = (files: ReadonlyArray<File>): ReadonlyMap<Id<"photos">, Id<"photos">> => {
  const there = files.filter((file) => file.isRead && file.shelf !== "missing");
  const liveIds = new Set(there.flatMap(({ writes }) => writes ?? []));

  return new Map(
    [...liveIds].flatMap((liveId) => {
      const shot = there.filter(({ writes }) => writes === liveId);
      const clips = inTurn(shot.filter(({ kind }) => kind === "video"));

      return inTurn(shot.filter(({ kind }) => kind === "image")).flatMap((still, n) => {
        const clip = clips[n];

        return clip === undefined ? [] : [[clip.id, still.id] as const];
      });
    }),
  );
};

/** The model after a step, given the files that step left and how it was before. */
const settled = (files: ReadonlyArray<File>, before: ReadonlyArray<File>, vault: boolean) => {
  const photoOf = pairs(files);

  return files.map((file): File => {
    const of = photoOf.get(file.id) ?? null;

    if (of !== null || file.of === null || file.shelf === "missing") return { ...file, of };

    const showed =
      files.find(({ id }) => id === file.of) ?? before.find(({ id }) => id === file.of);

    return { ...file, of, shelf: vault ? (showed?.shelf ?? "timeline") : "timeline" };
  });
};

const at = fc.nat({ max: 30 });

const NAMES = fc.nat({ max: 9 });

const added: fc.Arbitrary<Step> = fc.record({
  kind: fc.constant("add" as const),
  file: fc.constantFrom("image" as const, "video" as const),
  size: fc.constantFrom("still" as const, "sharedStill", "clip", "sharedClip"),
  name: NAMES,
  liveId: fc.oneof(
    { weight: 6, arbitrary: fc.constant("A") },
    { weight: 2, arbitrary: fc.constant("B") },
    { weight: 1, arbitrary: fc.constant(null) },
  ),
});

const doing = (...kinds: ReadonlyArray<Exclude<Step["kind"], "add">>): fc.Arbitrary<Step> =>
  fc.record({ kind: fc.constantFrom(...kinds), at });

const steps = (own: fc.Arbitrary<Step>) =>
  fc.array(
    fc.oneof(
      { weight: 5, arbitrary: added },
      { weight: 6, arbitrary: doing("read") },
      { weight: 1, arbitrary: doing("unread") },
      { weight: 6, arbitrary: own },
    ),
    { minLength: 6, maxLength: 18 },
  );

type OneFile = Pick<Extract<Step, { readonly kind: "add" }>, "file" | "size">;

const [STILL, SHARED_STILL, CLIP, SHARED_CLIP] = [
  { file: "image", size: "still" },
  { file: "image", size: "sharedStill" },
  { file: "video", size: "clip" },
  { file: "video", size: "sharedClip" },
] as const satisfies ReadonlyArray<OneFile>;

/** What a library holds under one id when a shot was shared, too. */
const SHOTS = {
  "2 and 2": [STILL, SHARED_STILL, CLIP, SHARED_CLIP],
  "2 and 3": [STILL, SHARED_STILL, CLIP, SHARED_CLIP, SHARED_CLIP],
  "1 and 2": [STILL, CLIP, SHARED_CLIP],
  "2 and 1": [STILL, SHARED_STILL, CLIP],
} as const satisfies Readonly<Record<string, ReadonlyArray<OneFile>>>;

/**
 * All files of one shot, added and read in any order, and then what a person or a disk does to them.
 * At the end every file is read, so the shot is whole but for what was deleted or is missing.
 */
const shotSteps = (files: ReadonlyArray<OneFile>, own: fc.Arbitrary<Step>) =>
  fc
    .record({
      files: fc.shuffledSubarray([...files], { minLength: files.length }),
      names: fc.array(NAMES, { minLength: files.length, maxLength: files.length }),
      reads: fc.shuffledSubarray([...files.keys()], { minLength: files.length }),
      does: fc.array(own, { minLength: 2, maxLength: 6 }),
      early: fc.nat({ max: files.length }),
    })
    .map(({ files: came, names, reads, does, early }): ReadonlyArray<Step> => {
      const adds = came.map(({ file, size }, n) => ({
        file,
        size,
        kind: "add" as const,
        name: names[n] ?? 0,
        liveId: "A",
      }));

      const read = reads.map((n) => ({ kind: "read" as const, at: n }));

      // What is done early finds some files not read yet.
      return [adds, read.slice(0, early), does.slice(0, 2), read, does.slice(2)].flat();
    });

interface World {
  readonly core: CoreStack;
  readonly who: Member;
  readonly place: PlaceId;
  readonly vault: boolean;
}

const COMMANDS = {
  archive: { from: ["timeline"], to: "archive" },
  unarchive: { from: ["archive"], to: "timeline" },
  trash: { from: ["timeline", "archive"], to: "trash" },
} as const;

/** Has a step happen on the stack, and answers what files the model has of it before pairing. */
const happened = async (
  { core, who, place, vault }: World,
  files: ReadonlyArray<File>,
  archivedBefore: Set<Id<"photos">>,
  step: Step,
  n: number,
): Promise<ReadonlyArray<File>> => {
  const { client } = who.signedIn;

  if (step.kind === "add") {
    const name = `${step.name}-${n}`;

    const [id] = await addPhotos(core, place, [
      {
        name,
        takenAt: JULY + n,
        bytes: BYTES,
        kind: step.file,
        sha256: name,
        size: SIZES[step.size],
      },
    ]);

    if (id === undefined) throw new Error("A new photo has an ID");

    const file = { id, name, kind: step.file, size: step.size, writes: step.liveId };

    return [...files, { ...file, isRead: false, shelf: "timeline", of: null }];
  }

  const file = files[step.at % Math.max(files.length, 1)];

  if (file === undefined) return files;

  const as = (changes: Partial<File>) =>
    files.map((one) => (one.id === file.id ? { ...one, ...changes } : one));

  if (step.kind === "read" || step.kind === "unread") {
    const isRead = step.kind === "read";

    await readAs(core, file.id, isRead ? file.writes : null);

    return as({ isRead });
  }

  if (step.kind === "flip") {
    if (vault) return files;

    await flip(core, file.id);

    return as({ shelf: file.shelf === "missing" ? "timeline" : "missing" });
  }

  if (step.kind === "drop") {
    // Only what is in the trash of a vault is deleted. Its clip goes with it, but for one that another
    // photo of its id on show is without.
    if (vault && (file.of !== null || file.shelf !== "trash")) return files;

    expect(await dropFrom(core, place, [file.id])).toBe(true);

    const isWaitedFor = files.some(
      ({ id, kind, isRead: read, writes, shelf }) =>
        kind === "image" &&
        read &&
        writes === file.writes &&
        (shelf === "timeline" || shelf === "archive") &&
        !files.some(({ of }) => of === id),
    );

    return files.filter(
      ({ id, of }) => id !== file.id && !(vault && of === file.id && !isWaitedFor),
    );
  }

  const photoIds = [file.id];

  const command = () => {
    if (step.kind === "restore") return client.mutation(api.photos.assets.restore, { photoIds });

    return step.kind === "trash"
      ? client.mutation(api.photos.assets.trash, { photoIds })
      : client.mutation(api.photos.assets.archive, {
          photoIds,
          archived: step.kind === "archive",
        });
  };

  // Nobody does anything to a clip but through its photo.
  if (file.of !== null) {
    expect(await refusal(command())).toBe("not_found");

    return files;
  }

  if (step.kind === "restore") {
    await command();

    return as(
      file.shelf === "trash" ? { shelf: archivedBefore.has(file.id) ? "archive" : "timeline" } : {},
    );
  }

  if (step.kind !== "trash" && file.shelf === "trash") return files;

  await command();

  const { from, to } = COMMANDS[step.kind];

  if (!from.some((shelf) => shelf === file.shelf)) return files;

  if (to === "trash" && file.shelf === "archive") archivedBefore.add(file.id);
  else if (to === "trash") archivedBefore.delete(file.id);

  return as({ shelf: to });
};

/** What a person sees on each shelf: each photo with the clip it plays. */
const seenBy = async ({ who, place, vault }: World) => {
  const { client } = who.signedIn;
  const shelves: ReadonlyArray<Shelf> = vault ? ["timeline", "archive", "trash"] : ["timeline"];

  const seen = await Promise.all(
    shelves.map(async (shelf) => {
      const [{ page }, months] = await Promise.all([
        timelinePage(who.signedIn, { shelf, place }),
        client.query(api.photos.timeline.months, { shelf, place }),
      ]);

      expect(months.reduce((sum, { count }) => sum + count, 0)).toBe(page.length);
      expect(new Set(idsOf({ page })).size).toBe(page.length);

      return Promise.all(
        page.map(async ({ id, live }) => {
          const photo = await client.query(api.photos.assets.get, { photoId: id });

          expect(photo.clip !== null).toBe(live);

          return { shelf, id, clip: photo.clip?.id ?? null };
        }),
      );
    }),
  );

  return seen.flat().toSorted((one, other) => (one.id < other.id ? -1 : 1));
};

const expected = (files: ReadonlyArray<File>) =>
  files
    .flatMap(({ of, shelf, id }) =>
      of !== null || shelf === "missing"
        ? []
        : [{ shelf, id, clip: files.find((file) => file.of === id)?.id ?? null }],
    )
    .toSorted((one, other) => (one.id < other.id ? -1 : 1));

/** Holds that the place is as the model says, and that whoever counts its files counts each once. */
const agrees = async (world: World, files: ReadonlyArray<File>): Promise<void> => {
  const { core, place, vault } = world;

  const [seen, stored, { kept, counted }] = await Promise.all([
    seenBy(world),
    filesOf(core, place),
    tallyOf(core, place),
  ]);

  expect(seen).toEqual(expected(files));

  // Each file that is there is shown exactly once, whatever the model says.
  const shown = seen.flatMap(({ id, clip }) => (clip === null ? [id] : [id, clip]));
  const there = stored.filter(({ shelf }) => shelf !== "missing").map(({ id }) => id);

  expect(shown.toSorted()).toEqual(there.toSorted());
  expect(kept).toEqual(counted);

  if (vault) expect(kept.bytes).toBe(files.length * BYTES);
  else expect(kept.items).toBe(seen.length);
};

const plays = async (world: World, made: ReadonlyArray<Step>): Promise<void> => {
  const archivedBefore = new Set<Id<"photos">>();
  let files: ReadonlyArray<File> = [];

  await inOrder(
    made.map((step, n) => ({ step, n })),
    async ({ step, n }) => {
      const next = await happened(world, files, archivedBefore, step, n);

      // A clip that is freed was archived before if its photo was.
      const paired = settled(next, files, world.vault);

      for (const file of paired) {
        const was = next.find(({ id }) => id === file.id)?.of ?? null;

        if (was !== null && file.of === null) {
          if (archivedBefore.has(was)) archivedBefore.add(file.id);
          else archivedBefore.delete(file.id);
        }
      }

      files = paired;

      await agrees(world, files);
    },
  );
};

const inVault = async (core: CoreStack, made: ReadonlyArray<Step>): Promise<void> => {
  const who = await member(core, "live-model");

  await plays({ core, who, place: await makeVault(core, who.userId), vault: true }, made);
};

const inLibrary = async (core: CoreStack, made: ReadonlyArray<Step>): Promise<void> => {
  const who = await sharedAdmin(core);
  const place = await makeLibrary(core, who, `Live ${unique()}`);

  await plays({ core, who, place, vault: false }, made);
};

const IN_VAULT = doing("archive", "unarchive", "trash", "trash", "restore", "drop");

const IN_LIBRARY = doing("flip", "flip", "flip", "drop");

// Each run has a place of its own.
describe.skipIf(stack === undefined).concurrent("Live Photos", { timeout: 300_000 }, () => {
  it.each([
    ["vault", IN_VAULT, inVault],
    ["library", IN_LIBRARY, inLibrary],
  ] as const)("show every file of a %s once after any order of events", async (_, own, run) => {
    if (stack === undefined) return;

    await fc.assert(
      fc.asyncProperty(steps(own), (made) => run(stack, made)),
      { numRuns: 40 },
    );
  });

  it.each(Object.entries(SHOTS))(
    "pair up a shot of %s files by size, in any order",
    async (_, files) => {
      if (stack === undefined) return;

      await Promise.all(
        [
          { own: IN_VAULT, run: inVault },
          { own: IN_LIBRARY, run: inLibrary },
        ].map(({ own, run }) =>
          fc.assert(
            fc.asyncProperty(shotSteps(files, own), (made) => run(stack, made)),
            { numRuns: 15 },
          ),
        ),
      );
    },
  );
});
