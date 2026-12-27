import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { api, internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { inOrder } from "../../convex/core/lib/inOrder";
import { GROUPS_PER_USER_MAX } from "../../convex/core/permissions/grants";
import { runFunction } from "../admin";
import { member, sharedAdmin } from "../devices";
import type { Member } from "../devices";
import { allPages, rowsBetween } from "../pages";
import { importGrants, seedLibraries } from "../probe";
import { failureOf, refusal, unique } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import type { CoreStack } from "../stack-env";
import { addPhotos, idsOf, makeLibrary, makeVault, timelinePage } from "./seed";
import type { PlaceId } from "./seed";

const stack = coreStackFromEnvFile();

const DAY_MS = 24 * 60 * 60 * 1000;

const JULY = Date.UTC(2024, 6, 1);

/** A person's vault and `count` libraries shared with them. */
const placesOf = async (
  core: CoreStack,
  who: Member,
  count: number,
): Promise<ReadonlyArray<PlaceId>> => {
  const admin = await sharedAdmin(core);
  const vaultId = await makeVault(core, who.userId);

  const libraries = await inOrder(
    Array.from({ length: count }, (_, n) => n),
    async (n) => makeLibrary(core, admin, `Timeline ${n} ${unique()}`),
  );

  if (libraries.length > 0) importGrants("view", [who.userId], libraries);

  return [vaultId, ...libraries];
};

const loader = (who: Member) => (options: Parameters<typeof timelinePage>[2]) =>
  timelinePage(who.signedIn, {}, options);

/** The second and third of a place's photos, which `lists one month` has taken in July. */
const julyOf = (ids: ReadonlyArray<Id<"photos">> | undefined) => ids?.slice(1, 3) ?? [];

const expectNewestFirst = (dates: ReadonlyArray<number>): void => {
  expect(dates).toEqual(dates.toSorted((one, other) => other - one));
};

describe.skipIf(stack === undefined)("the timeline", { timeout: 180_000 }, () => {
  it("merges a vault and libraries by date, each photo once, whatever dates they share", async () => {
    if (stack === undefined) return;
    const who = await member(stack, "timeline");
    const places = await placesOf(stack, who, 4);

    // Every place holds photos of the same seven moments, three of each in a place.
    const added = await inOrder(places, async (place) =>
      addPhotos(
        stack,
        place,
        Array.from({ length: 21 }, (_, n) => ({
          name: `p${n}`,
          takenAt: JULY + (n % 7) * DAY_MS,
        })),
      ),
    );

    const pages = await allPages(loader(who), 8);
    const photos = pages.flatMap((page) => page.page);

    expect(pages.length).toBeGreaterThan(12);
    expectNewestFirst(photos.map((photo) => photo.takenAt));
    expect(photos.map((photo) => photo.id).toSorted()).toEqual(added.flat().toSorted());

    // A client puts photos of one moment in the list's order by what they carry.
    expect(photos.map(({ id }) => id)).toEqual(
      photos
        .toSorted(
          (one, other) =>
            other.takenAt - one.takenAt ||
            (one.tie < other.tie ? 1 : 0) - (one.tie > other.tie ? 1 : 0),
        )
        .map(({ id }) => id),
    );
    expect(new Set(photos.map(({ takenAt, tie }) => `${takenAt} ${tie}`)).size).toBe(photos.length);

    const own = photos.filter(({ inVault }) => inVault).map(({ id }) => id);

    expect(own.toSorted()).toEqual([...(added[0] ?? [])].toSorted());

    const months = await who.signedIn.client.query(api.photos.timeline.months, {
      shelf: "timeline",
    });

    expect(months).toEqual([{ month: "2024-07", count: 105 }]);
  });

  it("keeps loaded pages whole when a photo arrives between them, and pins a page's end", async () => {
    if (stack === undefined) return;
    const who = await member(stack, "timeline-insert");
    const places = await placesOf(stack, who, 2);
    const [vault, library] = places;

    if (vault === undefined || library === undefined) throw new Error("no places");

    const older = await inOrder([...places.entries()], async ([n, place]) =>
      addPhotos(
        stack,
        place,
        Array.from({ length: 10 }, (_, k) => ({
          name: `p${k}`,
          takenAt: JULY - (k * 3 + n) * DAY_MS,
        })),
      ),
    );

    const load = loader(who);
    const first = await load({ numItems: 6, cursor: null });
    const second = await load({ numItems: 6, cursor: first.continueCursor });

    const last = first.page.at(-1);

    if (last === undefined) throw new Error("the first page is empty");

    // One at the very moment the first page ended on, one inside it, and one newer than it all.
    const arrived = [
      ...(await addPhotos(stack, library, [
        { name: "same moment", takenAt: last.takenAt },
        { name: "inside", takenAt: last.takenAt + 1 },
      ])),
      ...(await addPhotos(stack, vault, [{ name: "newest", takenAt: JULY + DAY_MS }])),
    ];

    const reloaded = [
      ...(await rowsBetween(load, 6, null, first.continueCursor)),
      ...(await rowsBetween(load, 6, first.continueCursor, second.continueCursor)),
    ];

    const rest = (await allPages(load, 6, second.continueCursor)).flatMap((page) => page.page);
    const seen = [...reloaded, ...rest];

    expectNewestFirst(seen.map((photo) => photo.takenAt));
    expect(seen.map((photo) => photo.id).toSorted()).toEqual(
      [...older.flat(), ...arrived].toSorted(),
    );
    // Read on from the first page's cursor alone, no photo that was after it is lost or repeated.
    expect(idsOf(await load({ numItems: 6, cursor: first.continueCursor }))).toEqual(
      expect.arrayContaining(idsOf(second).slice(0, 4)),
    );
  });

  it("asks to split a pinned page that grew past what one call reads", async () => {
    if (stack === undefined) return;
    const who = await member(stack, "timeline-split");
    const [vault] = await placesOf(stack, who, 0);

    if (vault === undefined) throw new Error("no vault");

    await addPhotos(stack, vault, [
      { name: "new", takenAt: JULY + DAY_MS },
      { name: "old", takenAt: JULY },
    ]);

    const load = loader(who);
    const first = await load({ numItems: 2, cursor: null });

    const grown = await addPhotos(
      stack,
      vault,
      Array.from({ length: 450 }, (_, n) => ({ name: `g${n}`, takenAt: JULY + 1 + n })),
    );

    const pinned = await load({ numItems: 2, cursor: null, endCursor: first.continueCursor });

    expect(pinned.pageStatus).toBe("SplitRequired");
    expect(pinned.page).toHaveLength(200);
    expect(pinned.continueCursor).toBe(first.continueCursor);

    const whole = await rowsBetween(load, 2, null, first.continueCursor);

    expect(new Set(whole.map((photo) => photo.id))).toEqual(new Set([...idsOf(first), ...grown]));
    expect(whole).toHaveLength(452);
  });

  it("lists one month, one place, or one shelf", async () => {
    if (stack === undefined) return;
    const who = await member(stack, "timeline-narrow");
    const [vault, library] = await placesOf(stack, who, 1);

    if (vault === undefined || library === undefined) throw new Error("no places");

    const [inVault, inLibrary] = await Promise.all(
      [vault, library].map(async (place) =>
        addPhotos(stack, place, [
          { name: "last of june", takenAt: JULY - 1 },
          { name: "first of july", takenAt: JULY },
          { name: "last of july", takenAt: Date.UTC(2024, 7, 1) - 1 },
          { name: "first of august", takenAt: Date.UTC(2024, 7, 1) },
          { name: "before 1970", takenAt: Date.UTC(1955, 4, 5) },
        ]),
      ),
    );

    const july = await timelinePage(
      who.signedIn,
      { month: "2024-07" },
      { numItems: 1, cursor: null },
    );

    const rest = await allPages(
      (options) => timelinePage(who.signedIn, { month: "2024-07" }, options),
      1,
      july.continueCursor,
    );

    expect(
      [...july.page, ...rest.flatMap((page) => page.page)].map((p) => p.id).toSorted(),
    ).toEqual([...julyOf(inVault), ...julyOf(inLibrary)].toSorted());
    expect(
      idsOf(await timelinePage(who.signedIn, { month: "2024-07", place: library })).toSorted(),
    ).toEqual(julyOf(inLibrary).toSorted());
    expect(idsOf(await timelinePage(who.signedIn, { month: "1955-05", place: vault }))).toEqual(
      inVault?.slice(4),
    );

    // A cursor whose date is negative goes on where it stood.
    const oldest = await allPages((options) => timelinePage(who.signedIn, {}, options), 3);

    expect(oldest.flatMap((page) => page.page)).toHaveLength(10);
    expect(idsOf(await timelinePage(who.signedIn, { shelf: "trash" }))).toEqual([]);
    expect(idsOf(await timelinePage(who.signedIn, { shelf: "archive", place: library }))).toEqual(
      [],
    );
  });

  it("refuses a month, a cursor, or a place that is not one", async () => {
    if (stack === undefined) return;
    const who = await member(stack, "timeline-refuse");
    const [vault] = await placesOf(stack, who, 0);
    const other = await member(stack, "timeline-refuse-other");
    const theirs = await makeVault(stack, other.userId);

    if (vault === undefined) throw new Error("no vault");

    const page = (args: Parameters<typeof timelinePage>[1], cursor: string | null = null) =>
      refusal(timelinePage(who.signedIn, args, { numItems: 5, cursor }));

    expect(
      await Promise.all([
        page({ month: "2024-13" }),
        page({ month: "July" }),
        page({}, "yesterday|tie"),
        page({}, "no tie"),
        page({ month: "2024-07" }, `${JULY - 1}|tie`),
        page({ place: theirs }),
      ]),
    ).toEqual([
      "invalid_args",
      "invalid_args",
      "invalid_args",
      "invalid_args",
      "invalid_args",
      "not_found",
    ]);
  });

  it("merges 16 places, and asks a person who sees more to name one", async () => {
    if (stack === undefined) return;
    const who = await member(stack, "timeline-many");
    const places = await placesOf(stack, who, 15);

    const added = await inOrder([...places.entries()], async ([n, place]) =>
      addPhotos(stack, place, [{ name: "p", takenAt: JULY + n * DAY_MS }]),
    );

    expect(idsOf(await timelinePage(who.signedIn))).toEqual(added.flat().toReversed());

    const admin = await sharedAdmin(stack);
    const extra = await makeLibrary(stack, admin, `Timeline extra ${unique()}`);

    const [photoId] = await addPhotos(stack, extra, [{ name: "extra", takenAt: JULY }]);

    importGrants("view", [who.userId], [extra]);

    expect(await refusal(timelinePage(who.signedIn))).toBe("invalid_args");
    expect(
      await refusal(who.signedIn.client.query(api.photos.timeline.months, { shelf: "timeline" })),
    ).toBe("invalid_args");
    expect(idsOf(await timelinePage(who.signedIn, { place: extra }))).toEqual([photoId]);
    // Only vaults have a trash, so the libraries a person sees do not count against that list.
    expect(await refusal(timelinePage(who.signedIn, { shelf: "trash" }))).toBe("accepted");
  });

  it("tells a person with more libraries than one call looks through so", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const who = await member(stack, "timeline-crowded");
    const { client } = who.signedIn;

    await inOrder(
      Array.from({ length: GROUPS_PER_USER_MAX }, (_, n) => n),
      async (n) => {
        const { groupId } = await admin.signedIn.client.mutation(
          api.core.permissions.groups.create,
          { name: `crowded-${unique()}-${n}` },
        );

        await admin.signedIn.client.mutation(api.core.permissions.groups.addMember, {
          groupId,
          userId: who.userId,
        });
      },
    );

    // Movies, so none is a photo library.
    await inOrder(
      Array.from({ length: 10 }, (_, n) => n),
      async (n) =>
        seedLibraries(
          stack,
          who,
          Array.from({ length: 50 }, (_library, k) => ({
            name: `Crowded ${n} ${k}`,
            kind: "movies" as const,
            items: [],
          })),
        ),
    );

    const refused = {
      code: "invalid_args",
      message: "You see too many libraries to look through for photos at once, so name one to list",
    };

    expect(await failureOf(timelinePage(who.signedIn))).toEqual(refused);
    expect(
      await failureOf(client.query(api.photos.timeline.months, { shelf: "timeline" })),
    ).toEqual(refused);
    expect(await refusal(timelinePage(who.signedIn, { shelf: "trash" }))).toBe("accepted");
  });

  it("goes on past a photo dated half a millisecond before 1970", async () => {
    if (stack === undefined) return;
    const who = await member(stack, "timeline-zero");
    const [vault] = await placesOf(stack, who, 0);

    if (vault === undefined) throw new Error("no vault");

    const added = await addPhotos(
      stack,
      vault,
      [5, 0, -0.5, -0, -5].map((takenAt, n) => ({ name: `p${n}`, takenAt })),
    );

    // One photo a page, and no more pages than photos: a cursor that repeats one never ends.
    const seenFrom = async (
      cursor: string | null,
      pages: number,
    ): Promise<ReadonlyArray<Id<"photos">>> => {
      if (pages === 0) return [];

      const page = await timelinePage(who.signedIn, {}, { numItems: 1, cursor });

      return [...idsOf(page), ...(await seenFrom(page.continueCursor, pages - 1))];
    };

    const seen = await seenFrom(null, added.length);

    expect(seen.toSorted()).toEqual(added.toSorted());
  });

  it("shows a photo whose file is gone from its library only when it is opened", async () => {
    if (stack === undefined) return;
    const who = await member(stack, "timeline-missing");
    const [, library] = await placesOf(stack, who, 1);

    if (library === undefined) throw new Error("no library");

    const [photoId] = await addPhotos(stack, library, [{ name: "gone", takenAt: JULY }]);

    if (photoId === undefined) throw new Error("no photo");

    await runFunction(
      stack,
      internal.photos.probe.replay,
      { place: library, calls: [[{ kind: "find", at: 0 }]] },
      Schema.Null,
    );

    expect(idsOf(await timelinePage(who.signedIn))).toEqual([]);
    expect(await who.signedIn.client.query(api.photos.assets.get, { photoId })).toMatchObject({
      shelf: "missing",
      name: "gone",
      place: { kind: "library", id: library },
    });
  });
});
