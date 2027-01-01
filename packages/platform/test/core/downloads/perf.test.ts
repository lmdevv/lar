import type { FunctionReturnType } from "convex/server";
import { describe, expect, it } from "vitest";

import type { DownloadItem } from "../../../commands/access";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { inOrder } from "../../../convex/core/lib/inOrder";
import { PAGE_ROWS_MAX } from "../../../convex/core/lib/paginate";
import { logMark, usageSince } from "../../admin";
import { enroll, member, sharedAdmin } from "../../devices";
import { allPages, counted, rowsBetween } from "../../pages";
import { importGrants, movie, seedLibraries, shareThroughEveryGroup } from "../../probe";
import { unique } from "../../sign-in";
import { coreStackFromEnvFile } from "../../stack-env";

const stack = coreStackFromEnvFile();

/** The most documents one fetch may read. */
const FETCH_READS_MAX = 20;

/**
 * Libraries a person downloads one item from: more than `FETCH_READS_MAX`, so a fetch that reads
 * every library or every download of theirs goes over it.
 */
const LIBRARIES = 30;

/**
 * Libraries a person in the most groups downloads from: more than one page of theirs decides, so
 * the list pages.
 */
const GROUPED_LIBRARIES = 100;

const FETCHES = 10;

const LIST_PAGE = 200;

type Entry = FunctionReturnType<typeof api.core.downloads.list>["page"][number];

const itemOf = (id: Id<"mediaFiles">): DownloadItem => ({ kind: "file", id });

describe.skipIf(stack === undefined)("downloads at scale", { timeout: 900_000 }, () => {
  it("issues tickets with few reads, however many downloads and libraries the person has", async () => {
    if (stack === undefined) return;

    const admin = await sharedAdmin(stack);
    const aiko = await member(stack, "perf-downloads");

    await enroll(aiko.signedIn, "Phone");

    const libraries = await seedLibraries(
      stack,
      admin,
      Array.from({ length: LIBRARIES }, (_, n) => ({
        name: `perf-${n}-${unique()}`,
        kind: "movies" as const,
        items: [movie(`kept-${n}.mkv`, 0)],
      })),
    );

    const kept = libraries.flatMap((library) => library.fileIds.map(itemOf));
    const client = aiko.signedIn.client;

    importGrants(
      "view",
      [aiko.userId],
      libraries.map((library) => library.libraryId),
    );
    await inOrder(kept, async (item) => client.mutation(api.core.downloads.add, { item }));

    const mark = await logMark(stack);

    await inOrder(kept.slice(0, FETCHES), async (item) =>
      client.mutation(api.core.downloads.fetch, { item }),
    );

    const fetchReads = (await usageSince(stack, mark, api.core.downloads.fetch, FETCHES))
      .filter((call) => call.committed)
      .map((call) => call.reads);

    process.stdout.write(
      `downloads fetch from ${LIBRARIES} libraries: reads per call ${fetchReads.join(", ")}\n`,
    );

    expect(fetchReads.length).toBeGreaterThanOrEqual(FETCHES);
    expect(Math.max(...fetchReads)).toBeLessThanOrEqual(FETCH_READS_MAX);
  });

  it("lists within one call's budget for a person in the most groups, over distinct libraries", async () => {
    if (stack === undefined) return;

    const admin = await sharedAdmin(stack);
    const viewer = await member(stack, "downloads-groups");

    await enroll(viewer.signedIn, "Phone");

    const libraries = await seedLibraries(
      stack,
      admin,
      Array.from({ length: GROUPED_LIBRARIES }, (_, n) => ({
        name: `groups-${n}-${unique()}`,
        kind: "movies" as const,
        items: [movie(`kept-${n}.mkv`, 0), movie(`ahead-${n}.mkv`, 0)],
      })),
    );

    await shareThroughEveryGroup(
      admin,
      viewer,
      libraries.map((library) => library.libraryId),
    );

    const [kept, ahead] = [0, 1].map((slot) =>
      libraries.flatMap((library) => library.fileIds.slice(slot, slot + 1).map(itemOf)),
    );

    if (kept === undefined || ahead === undefined) throw new Error("no items seeded");

    const client = viewer.signedIn.client;
    const add = (item: DownloadItem) => client.mutation(api.core.downloads.add, { item });

    await inOrder(kept, add);

    const list = counted<Entry>(async (paginationOpts) =>
      client.query(api.core.downloads.list, { paginationOpts }),
    );

    const mark = await logMark(stack);
    const pages = await allPages(list.load, LIST_PAGE);
    const listed = pages.flatMap((found) => found.page);
    const [first] = pages;

    if (first === undefined) throw new Error("listed no page");

    expect(pages.length).toBeGreaterThan(1);
    expect(listed.map((entry) => entry.item)).toEqual(kept.toReversed());
    expect(listed.every((entry) => entry.state === "available")).toBe(true);

    const newer = ahead.slice(0, first.page.length + 1);

    await inOrder(newer, add);

    const reloaded = await rowsBetween(list.load, LIST_PAGE, null, first.continueCursor);

    expect(reloaded.map((entry) => entry.item)).toEqual([
      ...newer.toReversed(),
      ...first.page.map((entry) => entry.item),
    ]);

    const reads = (await usageSince(stack, mark, api.core.downloads.list, list.calls()))
      .filter((call) => call.committed)
      .map((call) => call.reads);

    process.stdout.write(
      `downloads list from ${GROUPED_LIBRARIES} libraries for a person in the most groups: ` +
        `${first.page.length} rows a page, reads per call ${reads.join(", ")}\n`,
    );

    expect(Math.max(...reads)).toBeLessThanOrEqual(PAGE_ROWS_MAX);
  });
});
