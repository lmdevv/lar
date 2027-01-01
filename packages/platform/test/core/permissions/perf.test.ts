import { describe, expect, it } from "vitest";

import { api } from "../../../convex/_generated/api";
import { inOrder } from "../../../convex/core/lib/inOrder";
import { PAGE_ROWS_MAX } from "../../../convex/core/lib/paginate";
import { logMark, usageSince } from "../../admin";
import { importGrants, seedLibraries, sessionOf } from "../../probe";
import { createPerson, signInAs, unique } from "../../sign-in";
import { coreStackFromEnvFile } from "../../stack-env";

const stack = coreStackFromEnvFile();

/** At least as many grants as a page may read rows, so a scan of the table goes over. */
const GRANTS = PAGE_ROWS_MAX;

/** Calls of one page, each its own: every call reads the same, so two show the most one reads. */
const CALLS = 2;

const PAGE = 50;

describe.skipIf(stack === undefined)("the library list", { timeout: 600_000 }, () => {
  it("reads a bounded page however many grants the table holds", async () => {
    if (stack === undefined) return;
    const admin = await signInAs(stack, await createPerson(stack, "admin", "admin"));
    const manager = await sessionOf(await signInAs(stack, await createPerson(stack, "manager")));
    const viewer = await sessionOf(await signInAs(stack, await createPerson(stack, "viewer")));

    const half = Array.from({ length: GRANTS / 2 }, (_, n) => n);

    const films = await seedLibraries(
      stack,
      manager,
      half.map((n) => ({ name: `perf-${2 * n}`, kind: "movies", items: [] })),
    );

    const songs = await seedLibraries(
      stack,
      manager,
      half.map((n) => ({ name: `perf-${2 * n + 1}`, kind: "music", items: [] })),
    );

    const libraries = [...films, ...songs].map((seeded) => seeded.libraryId);

    const { groupId } = await admin.client.mutation(api.core.permissions.groups.create, {
      name: `perf-${unique()}`,
    });

    await admin.client.mutation(api.core.permissions.groups.addMember, {
      groupId,
      userId: viewer.userId,
    });

    importGrants("view", [viewer.userId], libraries.slice(0, 60));
    importGrants("edit", [groupId], libraries.slice(40, 100));

    const mark = await logMark(stack);

    const pages = await inOrder(
      Array.from({ length: CALLS }, (_, n) => n),
      async (n) =>
        viewer.signedIn.client.query(api.core.libraries.list, {
          paginationOpts: { numItems: PAGE, cursor: null, id: n },
        }),
    );

    const reads = (await usageSince(stack, mark, api.core.libraries.list, CALLS))
      .filter((call) => call.committed)
      .map((call) => call.reads);

    expect(pages.every(({ page }) => page.length === PAGE)).toBe(true);
    expect(reads.length).toBeGreaterThanOrEqual(CALLS);
    expect(Math.max(...reads)).toBeLessThanOrEqual(PAGE_ROWS_MAX);
  });
});
