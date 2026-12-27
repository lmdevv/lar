import { beforeAll, describe, expect, it } from "vitest";

import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { inOrder } from "../../convex/core/lib/inOrder";
import { patchByHand } from "../admin";
import { member } from "../devices";
import type { Member } from "../devices";
import { refusal, unique } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import type { CoreStack } from "../stack-env";
import { addPhotos, makeVault, tallyOf } from "./seed";
import {
  DAY_MS,
  batch,
  batches,
  clockNow,
  countAll,
  firstBatch,
  ownsClock,
  startRun,
  trashDaysAgo,
  trashedAt,
  vaultsOf,
} from "./trashing";
import { storedOf } from "./worker";

/**
 * Taking a change back as a client does it: a trashing by `restore`, and a restore by `trash` from
 * the shelf the photos came back to. Neither may bring a photo where a purge finds it by mistake.
 */

const stack = coreStackFromEnvFile();

type PhotoIds = ReadonlyArray<Id<"photos">>;

/** A person with a vault of `count` photos on the timeline, a second between them. */
const keeper = async (core: CoreStack, name: string, count: number) => {
  const who = await member(core, name);
  const vaultId = await makeVault(core, who.userId);

  const photos = await addPhotos(
    core,
    vaultId,
    Array.from({ length: count }, (_, n) => ({
      name: `u${n}-${unique()}`,
      takenAt: Date.UTC(2024, 6, 1) + n * 1000,
    })),
  );

  return { who, vaultId, photos };
};

const trash = (who: Member, photoIds: PhotoIds) =>
  who.signedIn.client.mutation(api.photos.assets.trash, { photoIds: [...photoIds] });

/** Takes a restore back: into the trash, but only what is still on the shelf it came back to. */
const trashFrom = (who: Member, from: "timeline" | "archive", photoIds: PhotoIds) =>
  who.signedIn.client.mutation(api.photos.assets.trash, { photoIds: [...photoIds], from });

const restore = (who: Member, photoIds: PhotoIds) =>
  who.signedIn.client.mutation(api.photos.assets.restore, { photoIds: [...photoIds] });

const empty = (who: Member) =>
  who.signedIn.client.mutation(api.photos.trash.empty, { confirm: true });

const shelvesOf = async (core: CoreStack, photoIds: PhotoIds) =>
  (await storedOf(core, photoIds)).map((photo) => photo?.shelf ?? null);

const movedTo = (shelf: "timeline" | "archive" | "trash", photoIds: PhotoIds) =>
  photoIds.map((id) => ({ id, shelf }));

const emptiedAtOf = async (core: CoreStack, who: Member): Promise<number> => {
  const [vault] = await vaultsOf(core, who);

  if (vault === undefined || vault.emptiedAt === null) throw new Error("It was never emptied");

  return vault.emptiedAt;
};

const expectCounted = async (core: CoreStack, vaultId: Id<"photoVaults">): Promise<void> => {
  const { kept, counted } = await tallyOf(core, vaultId);

  expect(kept).toEqual(counted);
};

describe.skipIf(stack === undefined)("a change to photos taken back", { timeout: 120_000 }, () => {
  ownsClock(stack);

  beforeAll(async () => {
    if (stack !== undefined) await countAll(stack);
  });

  it("brings nothing back from a trash its owner emptied, and says so", async () => {
    if (stack === undefined) return;
    const { who, vaultId, photos } = await keeper(stack, "undo-emptied", 3);
    const [gone, kept] = [photos.slice(0, 2), photos.slice(2)];

    expect(await trash(who, gone)).toEqual(movedTo("trash", gone));
    expect(await empty(who)).toEqual({ photos: 2 });
    await expect
      .poll(async () => shelvesOf(stack, gone), { timeout: 30_000, interval: 100 })
      .toEqual([null, null]);

    expect(await refusal(restore(who, gone))).toBe("not_found");

    // One that is gone takes the others of the call with it, so nothing is half taken back.
    await trash(who, kept);
    expect(await refusal(restore(who, photos))).toBe("not_found");
    expect(await shelvesOf(stack, kept)).toEqual(["trash"]);
    expect(await restore(who, kept)).toEqual(movedTo("timeline", kept));
    await expectCounted(stack, vaultId);
  });

  it("puts restored photos in the trash anew, after any emptying before it", async () => {
    if (stack === undefined) return;
    const { who, vaultId, photos } = await keeper(stack, "undo-restore", 4);
    const [plain, filed] = [photos.slice(0, 2), photos.slice(2)];

    await who.signedIn.client.mutation(api.photos.assets.archive, {
      photoIds: [...filed],
      archived: true,
    });
    await trashDaysAgo(stack, who, photos, 40);
    expect(await restore(who, photos)).toEqual([
      ...movedTo("timeline", plain),
      ...movedTo("archive", filed),
    ]);

    // An emptying that is far ahead of the photos trashed after it.
    const emptiedAt = (await clockNow(stack)).lived + 5 * DAY_MS;

    await patchByHand(stack, "photoVaults", [vaultId], { emptiedAt, lastTrashedAt: emptiedAt });
    expect(await trashFrom(who, "timeline", photos)).toEqual(movedTo("trash", plain));
    expect(await trashFrom(who, "archive", photos)).toEqual(movedTo("trash", filed));

    const times = await inOrder(photos, (id) => trashedAt(stack, id));

    expect(Math.min(...times)).toBeGreaterThan(emptiedAt);

    // Neither what the owner emptied nor the 30 days of the time before take them.
    await batches(stack, firstBatch(vaultId, null));
    await batches(stack, firstBatch(vaultId, await startRun(stack)));
    expect(new Set(await shelvesOf(stack, photos))).toEqual(new Set(["trash"]));

    // Each remembers where it was, though it was put there twice.
    expect(await restore(who, photos)).toEqual([
      ...movedTo("timeline", plain),
      ...movedTo("archive", filed),
    ]);
    await expectCounted(stack, vaultId);
  });

  it("holds between two batches of a purge", async () => {
    if (stack === undefined) return;
    const { who, vaultId, photos } = await keeper(stack, "undo-between", 150);

    // The last trashed go first, so the first batch takes a hundred of these.
    const [later, sooner] = [photos.slice(0, 50), photos.slice(50)];

    await trashDaysAgo(stack, who, later, 90);
    await trashDaysAgo(stack, who, sooner, 60);

    const next = await batch(stack, firstBatch(vaultId, await startRun(stack)));

    if (next === null) throw new Error("One batch deleted it all");

    expect(await refusal(restore(who, sooner))).toBe("not_found");

    const [again, back] = [later.slice(0, 20), later.slice(20, 40)];

    expect(await restore(who, [...again, ...back])).toEqual(
      movedTo("timeline", [...again, ...back]),
    );
    expect(await trashFrom(who, "timeline", again)).toEqual(movedTo("trash", again));

    await batches(stack, next);
    expect(new Set(await shelvesOf(stack, again))).toEqual(new Set(["trash"]));
    expect(new Set(await shelvesOf(stack, back))).toEqual(new Set(["timeline"]));
    expect(new Set(await shelvesOf(stack, later.slice(40)))).toEqual(new Set([null]));
    await expectCounted(stack, vaultId);
  });

  it("loses no photo that it answered for while the trash is emptied", async () => {
    if (stack === undefined) return;
    const { who, vaultId, photos } = await keeper(stack, "undo-raced", 400);

    await trash(who, photos.slice(0, 200));
    await trash(who, photos.slice(200));
    expect(await empty(who)).toEqual({ photos: 400 });

    const groups = Array.from({ length: 40 }, (_, n) => photos.slice(n * 10, (n + 1) * 10));

    /** Takes the trashing back and then that too, and answers whether the photos were still there. */
    const thereAndBack = async (ids: PhotoIds): Promise<boolean> => {
      if ((await refusal(restore(who, ids))) !== "accepted") return false;

      expect(await trashFrom(who, "timeline", ids)).toEqual(movedTo("trash", ids));

      return true;
    };

    const rescued = await Promise.all(groups.map(thereAndBack));
    const [kept, gone] = [true, false].map((is) => groups.filter((_, n) => rescued[n] === is));

    if (kept === undefined || gone === undefined) throw new Error("There are two kinds");

    await expect
      .poll(async () => new Set(await shelvesOf(stack, gone.flat().slice(0, 200))), {
        timeout: 60_000,
        interval: 100,
      })
      .toEqual(new Set(gone.length === 0 ? [] : [null]));

    // One more emptying of all that was marked finds nothing it may take.
    await batches(stack, firstBatch(vaultId, null));

    const shelves = await inOrder(groups, (ids) => shelvesOf(stack, ids));

    expect(shelves.map((ten) => new Set(ten))).toEqual(
      rescued.map((is) => new Set([is ? "trash" : null])),
    );

    const emptiedAt = await emptiedAtOf(stack, who);
    const times = await inOrder(kept.flat().slice(0, 20), (id) => trashedAt(stack, id));

    expect(times.every((at) => at > emptiedAt)).toBe(true);
    await expectCounted(stack, vaultId);
  });
});
