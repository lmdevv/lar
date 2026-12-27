import { Schema } from "effect";
import * as fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

import { api, internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { inOrder } from "../../convex/core/lib/inOrder";
import { insertByHand, logMark, runFunction, usageSince } from "../admin";
import { member, sharedAdmin } from "../devices";
import type { Member } from "../devices";
import { failureOf, refusal, signIn, unique } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import type { CoreStack } from "../stack-env";
import { addPhotos, isPhotoId, keyFor, makeVault, removeAccount } from "./seed";
import {
  begin,
  cancel,
  commit,
  committed,
  foundAt,
  giveUpStarted,
  hashNow,
  start,
} from "./uploading";

/** How much room a person's photos take, and the limit an admin puts on it. */

const stack = coreStackFromEnvFile();

const { assets, trash, vault } = api.photos;

const { photoStorage } = api.core.accounts;

const JULY = Date.UTC(2024, 6, 1);

const roomOf = (who: Member) => who.signedIn.client.query(vault.storage, {});

const usedOf = async (who: Member): Promise<number> => (await roomOf(who)).usedBytes;

const limit = (admin: Member, who: Member, bytes: number | null) =>
  admin.signedIn.client.mutation(photoStorage.setLimit, { userId: who.userId, bytes });

/** The rows that take room in a vault. */
const rowsOf = (core: CoreStack, vaultId: Id<"photoVaults">) =>
  runFunction(
    core,
    internal.photos.probe.roomRows,
    { vaultId },
    Schema.Struct({
      photos: Schema.Array(
        Schema.Struct({
          id: Schema.declare(isPhotoId),
          sha256: Schema.String,
          bytes: Schema.Finite,
          shelf: Schema.String,
        }),
      ),
      uploads: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          sha256: Schema.NullOr(Schema.String),
          bytes: Schema.Finite,
        }),
      ),
    }),
  );

type Rows = Awaited<ReturnType<typeof rowsOf>>;

/**
 * What the rows add up to: every photo, and every upload but one that is to bring a photo's original
 * again, which has its hash and its size.
 */
const countedFrom = ({ photos, uploads }: Rows): number => {
  const brought = uploads.filter(
    (upload) =>
      !photos.some((photo) => photo.sha256 === upload.sha256 && photo.bytes === upload.bytes),
  );

  return [...photos, ...brought].reduce((sum, { bytes }) => sum + bytes, 0);
};

const trashIsEmpty = (core: CoreStack, vaultId: Id<"photoVaults">): Promise<void> =>
  expect
    .poll(
      async () =>
        (await rowsOf(core, vaultId)).photos.filter(({ shelf }) => shelf === "trash").length,
      { timeout: 60_000, interval: 20 },
    )
    .toBe(0);

/** Deletes what is in the trash for good. */
const emptied = async (core: CoreStack, who: Member, vaultId: Id<"photoVaults">): Promise<void> => {
  await who.signedIn.client.mutation(trash.empty, { confirm: true });
  await trashIsEmpty(core, vaultId);
};

/** A photo of `bytes` uploaded to the vault of `who`, with its hash. */
const uploaded = async (core: CoreStack, who: Member, bytes: number) => {
  const sha256 = hashNow();
  const uploadId = await begin(core, who, { bytes, sha256 });
  const { photoId } = await committed(core, who, uploadId, sha256);

  if (!isPhotoId(photoId)) throw new Error("A photo has an ID");

  return { photoId, sha256, uploadId };
};

/** The files a run uploads, by their place in this list: 100 bytes, 200, and so on. */
const FILES = 4;

const sizeOf = (file: number): number => (file + 1) * 100;

const at = fc.nat({ max: 20 });

const step = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant("start" as const),
      file: fc.nat({ max: FILES - 1 }),
      /**
       * Whether the client hashed the file before it asked, or gives the file's hash for another
       * file, which has another size.
       */
      hashed: fc.constantFrom("no" as const, "yes" as const, "wrong" as const),
      /** Whether the original of a photo the vault has is whole on the disk. */
      whole: fc.boolean(),
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({ kind: fc.constant("commit" as const), at, whole: fc.boolean() }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constantFrom(
        "cancel" as const,
        "trash" as const,
        "restore" as const,
        "archive" as const,
      ),
      at,
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("empty" as const) }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("limit" as const),
      bytes: fc.option(fc.nat({ max: 1500 })),
    }),
  },
);

type Step = typeof step extends fc.Arbitrary<infer One> ? One : never;

/** One person's vault, and what a test knows of the files it sent there. */
interface Bench {
  readonly core: CoreStack;
  readonly admin: Member;
  readonly who: Member;
  readonly vaultId: Id<"photoVaults">;
  /** The hash of each file of this run. */
  readonly hashes: ReadonlyArray<string>;
  /** What the bytes of each unfinished upload hash to. */
  readonly sent: Map<string, string>;
}

/** Asks to start an upload, and says what the server finds when it is asked to look. */
const asked = async (
  { core, who }: Bench,
  given: { readonly sha256: string | null; readonly bytes: number },
  whole: boolean,
) => {
  const first = await start(core, who, given);

  return first.kind === "check"
    ? start(core, who, { ...given, checked: foundAt(first.match.uploadId, whole) })
    : first;
};

const pick = <Item>(items: ReadonlyArray<Item>, index: number): Item | undefined =>
  items[index % Math.max(items.length, 1)];

const startStep = async (bench: Bench, made: Extract<Step, { readonly kind: "start" }>) => {
  const { core, who, vaultId, hashes, sent } = bench;
  const hash = hashes[made.file];

  if (hash === undefined) throw new Error("Each file has a hash");

  const isWrong = made.hashed === "wrong";
  const bytes = sizeOf(made.file) + (isWrong ? 50 : 0);
  const sha256 = made.hashed === "no" ? null : hash;
  const before = await rowsOf(core, vaultId);
  const { usedBytes, limitBytes } = await roomOf(who);
  const photo = before.photos.find((one) => one.sha256 === sha256);

  // What the vault has, or lost and gets again, or is being sent already.
  const isKnown =
    (photo !== undefined && (made.whole || photo.bytes === bytes)) ||
    before.uploads.some((one) => sha256 !== null && one.sha256 === sha256 && one.bytes === bytes);

  const fits = limitBytes === null || usedBytes + bytes <= limitBytes;
  const asking = asked(bench, { sha256, bytes }, made.whole);
  const outcome = await refusal(asking);

  // What is known is never refused; anything else is when it does not fit, and only for that.
  expect(outcome).toBe(isKnown || fits ? "accepted" : "conflict");

  if (outcome !== "accepted") {
    expect(await rowsOf(core, vaultId)).toEqual(before);

    return;
  }

  const answer = await asking;

  // The bytes that arrive hash to what they are, whatever the client said.
  if (answer.kind === "send") sent.set(answer.upload.uploadId, isWrong ? hashNow() : hash);
};

const commitStep = async (bench: Bench, made: Extract<Step, { readonly kind: "commit" }>) => {
  const { core, who, vaultId, sent } = bench;
  const upload = pick((await rowsOf(core, vaultId)).uploads, made.at);

  if (upload === undefined) return;

  const sha256 = sent.get(upload.id);

  if (sha256 === undefined) throw new Error("The run sent every upload there is");

  const first = await commit(core, who, upload.id, sha256);

  if (first.kind === "check" && first.match !== null) {
    await committed(core, who, upload.id, sha256, foundAt(first.match.uploadId, made.whole));
  }
};

const take = async (bench: Bench, made: Step): Promise<void> => {
  const { core, admin, who, vaultId } = bench;
  const { client } = who.signedIn;

  if (made.kind === "start") return startStep(bench, made);

  if (made.kind === "commit") return commitStep(bench, made);

  if (made.kind === "empty") return emptied(core, who, vaultId);

  if (made.kind === "limit") {
    await limit(admin, who, made.bytes);

    return;
  }

  const { photos, uploads } = await rowsOf(core, vaultId);

  if (made.kind === "cancel") {
    const upload = pick(uploads, made.at);

    if (upload !== undefined) await cancel(core, who, upload.id);

    return;
  }

  const photo = pick(
    photos.filter(({ shelf }) => (shelf === "trash") === (made.kind === "restore")),
    made.at,
  );

  if (photo === undefined) return;

  const photoIds = [photo.id];

  // Moves within the vault go through whatever the limit is.
  if (made.kind === "trash") await client.mutation(assets.trash, { photoIds });

  if (made.kind === "restore") await client.mutation(assets.restore, { photoIds });

  if (made.kind === "archive") {
    await client.mutation(assets.archive, { photoIds, archived: photo.shelf === "timeline" });
  }
};

/** Leaves nothing in the vault, and no limit. */
const clear = async ({ core, admin, who, vaultId }: Bench): Promise<void> => {
  const { photos, uploads } = await rowsOf(core, vaultId);

  await inOrder(uploads, ({ id }) => cancel(core, who, id));
  await limit(admin, who, null);

  if (photos.length > 0) {
    await who.signedIn.client.mutation(assets.trash, { photoIds: photos.map(({ id }) => id) });
    await emptied(core, who, vaultId);
  }
};

describe.skipIf(stack === undefined)("the room photos take", { timeout: 600_000 }, () => {
  afterEach(async () => {
    if (stack !== undefined) await giveUpStarted(stack);
  });

  it("is what a full count finds after any order of changes, and never passes the limit", async () => {
    if (stack === undefined) return;
    const [admin, who] = await Promise.all([sharedAdmin(stack), member(stack, "room-any")]);
    const vaultId = await makeVault(stack, who.userId);

    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 6, maxLength: 24 }), async (steps) => {
        const bench: Bench = {
          core: stack,
          admin,
          who,
          vaultId,
          hashes: Array.from({ length: FILES }, hashNow),
          sent: new Map(),
        };

        await clear(bench);

        await inOrder(steps, async (made) => {
          const before = await usedOf(who);

          await take(bench, made);

          const { usedBytes, limitBytes } = await roomOf(who);

          expect(usedBytes).toBe(countedFrom(await rowsOf(stack, vaultId)));

          // Only an upload that fits takes more, so only a lower limit leaves a vault past it.
          if (usedBytes > before) expect(usedBytes).toBeLessThanOrEqual(limitBytes ?? Infinity);
        });
      }),
      { numRuns: 40 },
    );
  });

  it("lets one of two uploads that start at once take the last of it", async () => {
    if (stack === undefined) return;
    const [admin, who] = await Promise.all([sharedAdmin(stack), member(stack, "room-race")]);

    await limit(admin, who, 1500);

    const outcomes = await Promise.all(
      Array.from({ length: 6 }, () => refusal(start(stack, who, { bytes: 1000 }))),
    );

    expect(outcomes.toSorted()).toEqual([
      "accepted",
      ...Array.from({ length: 5 }, () => "conflict"),
    ]);
    expect(await usedOf(who)).toBe(1000);
  });

  it("refuses a file past the limit in words that say whose it is, and what frees it", async () => {
    if (stack === undefined) return;
    const [admin, who] = await Promise.all([sharedAdmin(stack), member(stack, "room-words")]);

    await limit(admin, who, 2_500_000_000);

    const tooMuch = { bytes: 2_000_000_000, sha256: hashNow() };

    // To the byte, before there is a vault, and with a disk that has no room either.
    expect(
      await failureOf(start(stack, who, { bytes: 2_500_000_001, sha256: null, free: 0 })),
    ).toEqual({
      code: "conflict",
      message: "This doesn't fit in the 2.5 GB your photos may take.",
    });
    expect(await who.signedIn.client.query(vault.get, {})).toBeNull();
    expect(await start(stack, who, { bytes: 2_500_000_000, free: 0 })).toEqual({ kind: "full" });

    const { photoId } = await uploaded(stack, who, 1_000_000_000);

    expect((await failureOf(start(stack, who, tooMuch))).message).not.toContain("trash");

    await who.signedIn.client.mutation(assets.trash, { photoIds: [photoId] });

    expect(await failureOf(start(stack, who, tooMuch))).toEqual({
      code: "conflict",
      message:
        "This doesn't fit in the 2.5 GB your photos may take. Empty your trash to make room.",
    });

    // One as large as the limit fits in an empty vault, and a larger one in none.
    expect((await failureOf(start(stack, who, { bytes: 2_500_000_000 }))).message).toContain(
      "Empty your trash",
    );
    expect(await failureOf(start(stack, who, { bytes: 2_500_000_001 }))).toEqual({
      code: "conflict",
      message: "This doesn't fit in the 2.5 GB your photos may take.",
    });

    await limit(admin, who, 0);

    expect(await failureOf(start(stack, who, tooMuch))).toEqual({
      code: "conflict",
      message: "You can't add photos: your limit is 0.",
    });

    await limit(admin, who, 2_500_000_000);

    await emptied(stack, who, await makeVault(stack, who.userId));

    expect(await usedOf(who)).toBe(0);
    expect(await start(stack, who, tooMuch)).toMatchObject({ kind: "send" });
  });

  it("deletes nothing for a limit below what is there, and refuses only new files", async () => {
    if (stack === undefined) return;
    const [admin, who] = await Promise.all([sharedAdmin(stack), member(stack, "room-below")]);
    const { client } = who.signedIn;
    const kept = await uploaded(stack, who, 1000);
    const lost = await uploaded(stack, who, 2000);
    const sha256 = hashNow();
    const unfinished = await begin(stack, who, { bytes: 3000, sha256 });

    await limit(admin, who, 0);

    expect(await roomOf(who)).toEqual({ usedBytes: 6000, limitBytes: 0 });
    expect(await refusal(start(stack, who, { bytes: 1 }))).toBe("conflict");

    // The file is there already, so the answer is that it is.
    expect(
      await start(stack, who, { sha256: kept.sha256, checked: foundAt(kept.uploadId) }),
    ).toMatchObject({ kind: "have" });

    // One whose original is gone is sent again, in the place of what the vault counts already.
    const again = await begin(stack, who, {
      bytes: 2000,
      sha256: lost.sha256,
      checked: foundAt(lost.uploadId, false),
    });

    expect(await usedOf(who)).toBe(6000);

    await committed(stack, who, again, lost.sha256, foundAt(lost.uploadId, false));

    expect(await usedOf(who)).toBe(6000);

    // An upload that was let in before the limit goes on, and ends.
    expect(await start(stack, who, { bytes: 3000, sha256 })).toMatchObject({
      kind: "send",
      upload: { uploadId: unfinished },
    });
    await committed(stack, who, unfinished, sha256);

    await client.mutation(assets.trash, { photoIds: [kept.photoId] });
    await client.mutation(assets.restore, { photoIds: [kept.photoId] });
    await client.mutation(assets.archive, { photoIds: [kept.photoId], archived: true });

    expect(await roomOf(who)).toEqual({ usedBytes: 6000, limitBytes: 0 });

    await limit(admin, who, null);

    expect(await roomOf(who)).toEqual({ usedBytes: 6000, limitBytes: null });

    // Without a limit any size goes.
    expect(await start(stack, who, { bytes: 1e15 })).toMatchObject({ kind: "send" });
  });

  it("counts a file with a lost original's hash and another size as the new file it is", async () => {
    if (stack === undefined) return;
    const [admin, who] = await Promise.all([sharedAdmin(stack), member(stack, "room-lost")]);
    const { sha256, uploadId } = await uploaded(stack, who, 1000);
    const lost = { sha256, checked: foundAt(uploadId, false) };

    await limit(admin, who, 1000);

    expect(await refusal(start(stack, who, { ...lost, bytes: 1001 }))).toBe("conflict");
    expect(await refusal(start(stack, who, { ...lost, bytes: 999 }))).toBe("conflict");
    expect(await start(stack, who, { ...lost, bytes: 1000 })).toMatchObject({ kind: "send" });
    expect(await usedOf(who)).toBe(1000);

    await limit(admin, who, 3000);

    expect(await start(stack, who, { ...lost, bytes: 2000 })).toMatchObject({ kind: "send" });
    expect(await roomOf(who)).toEqual({ usedBytes: 3000, limitBytes: 3000 });
  });

  it("counts a lost original's new upload whole once its photo is being deleted", async () => {
    if (stack === undefined) return;
    const [admin, who] = await Promise.all([sharedAdmin(stack), member(stack, "room-purged")]);
    const place = await makeVault(stack, who.userId);
    const { photoId, sha256, uploadId } = await uploaded(stack, who, 1000);

    await begin(stack, who, { sha256, checked: foundAt(uploadId, false) });

    expect(await usedOf(who)).toBe(1000);

    // More favorites than one batch deletes, so the photo is `purging` in between.
    await insertByHand(
      stack,
      "photoFavorites",
      Array.from({ length: 50 }, () => ({
        userId: admin.userId,
        photoId,
        takenAt: JULY,
        tie: "by hand",
      })),
    );

    const drop = () =>
      runFunction(
        stack,
        internal.photos.probe.drop,
        { place, photoIds: [photoId] },
        Schema.Boolean,
      );

    expect(await drop()).toBe(false);
    expect((await rowsOf(stack, place)).photos).toEqual([]);
    expect(await usedOf(who)).toBe(1000);

    await expect.poll(drop, { timeout: 60_000, interval: 10 }).toBe(true);
    expect(await usedOf(who)).toBe(1000);
  });

  it("adds up every unfinished upload, and reads each once to start another", async () => {
    if (stack === undefined) return;
    const core = stack;
    const [admin, who] = await Promise.all([sharedAdmin(core), member(core, "room-open")]);
    const open = 98;

    await inOrder(Array.from({ length: open }, hashNow), (sha256) => begin(core, who, { sha256 }));

    /** The rows that the start of one more reads, which is given up again. */
    const readBy = async (): Promise<number> => {
      const mark = await logMark(core);

      await cancel(core, who, await begin(core, who));

      const calls = await usageSince(core, mark, api.photos.uploads.start, 1);

      return Math.min(...calls.flatMap(({ committed: done, reads }) => (done ? [reads] : [])));
    };

    const unlimited = await readBy();

    await limit(admin, who, (open + 1) * 1000);

    // The parts of the vault's count and the person, and not the uploads over again.
    expect((await readBy()) - unlimited).toBeLessThan(open / 2);
    expect(await refusal(start(core, who, { bytes: 1001 }))).toBe("conflict");
    expect(await start(core, who, { bytes: 1000 })).toMatchObject({ kind: "send" });
    expect(await usedOf(who)).toBe((open + 1) * 1000);
  });

  it("limits one person's photos and nobody else's", async () => {
    if (stack === undefined) return;

    const [admin, who, other] = await Promise.all([
      sharedAdmin(stack),
      member(stack, "room-one"),
      member(stack, "room-other"),
    ]);

    await limit(admin, who, 500);

    expect(await refusal(start(stack, who))).toBe("conflict");
    expect(await start(stack, other)).toMatchObject({ kind: "send" });
    expect(await roomOf(other)).toEqual({ usedBytes: 1000, limitBytes: null });
  });

  it("tells an admin the bytes and the limit alone, alike for no vault and an empty one", async () => {
    if (stack === undefined) return;

    const [admin, full, empty, none] = await Promise.all([
      sharedAdmin(stack),
      member(stack, "room-full"),
      member(stack, "room-empty"),
      member(stack, "room-none"),
    ]);

    const [vaultId] = await Promise.all([
      makeVault(stack, full.userId),
      makeVault(stack, empty.userId),
    ]);

    await addPhotos(stack, vaultId, [{ name: "a", takenAt: JULY, bytes: 7_000 }]);

    const shown = await Promise.all(
      [full, empty, none].map(({ userId }) =>
        admin.signedIn.client.query(photoStorage.get, { userId }),
      ),
    );

    expect(shown).toEqual([
      { usedBytes: 7_000, limitBytes: null },
      { usedBytes: 0, limitBytes: null },
      { usedBytes: 0, limitBytes: null },
    ]);
  });

  it("is an admin's to limit, with a key that has their scope too, and nobody else's", async () => {
    if (stack === undefined) return;

    const [admin, who, other] = await Promise.all([
      sharedAdmin(stack),
      member(stack, "room-mine"),
      member(stack, "room-theirs"),
    ]);

    const { userId } = who;

    const adminKey = await admin.signedIn.client.action(api.core.auth.apiKeys.create, {
      name: `room ${unique()}`,
      scopes: ["admin"],
    });

    const photosKey = await keyFor(stack, who, ["photos:read", "photos:play", "photos:edit"]);
    const { client: agent } = await signIn(stack, "apiKey", { key: adminKey.key });

    await agent.mutation(photoStorage.setLimit, { userId, bytes: 5_000 });

    expect(await agent.query(photoStorage.get, { userId })).toEqual({
      usedBytes: 0,
      limitBytes: 5_000,
    });
    expect(await photosKey.client.query(vault.storage, {})).toEqual({
      usedBytes: 0,
      limitBytes: 5_000,
    });

    const refused = await Promise.all(
      [who.signedIn.client, other.signedIn.client, photosKey.client].flatMap((client) => [
        refusal(client.query(photoStorage.get, { userId })),
        refusal(client.mutation(photoStorage.setLimit, { userId, bytes: null })),
      ]),
    );

    expect(new Set(refused)).toEqual(new Set(["forbidden"]));
    expect((await roomOf(who)).limitBytes).toBe(5_000);
  });

  it("takes a whole number of bytes, or none", async () => {
    if (stack === undefined) return;
    const [admin, who] = await Promise.all([sharedAdmin(stack), member(stack, "room-values")]);

    const refused = await Promise.all(
      [-1, 0.5, 2 ** 53, Infinity, Number.NaN].map((bytes) => refusal(limit(admin, who, bytes))),
    );

    expect(new Set(refused)).toEqual(new Set(["invalid_args"]));

    expect(await roomOf(who)).toEqual({ usedBytes: 0, limitBytes: null });
  });

  it("goes with the account", async () => {
    if (stack === undefined) return;
    const [admin, who] = await Promise.all([sharedAdmin(stack), member(stack, "room-gone")]);

    await limit(admin, who, 5_000);
    await uploaded(stack, who, 1_000);
    await removeAccount(admin, who);

    expect(
      await refusal(admin.signedIn.client.query(photoStorage.get, { userId: who.userId })),
    ).toBe("not_found");
  });
});
