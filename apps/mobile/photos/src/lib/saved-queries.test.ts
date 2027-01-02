import type { PageSpan } from "@lar-media/photos-core/paging";
import type { MonthBucket } from "@lar-media/photos-core/tile";
import { createPlatform } from "@lar-media/sdk/promise";
import type { HeldAnswer } from "@lar-media/sdk/react";
import { Predicate } from "effect";
import { describe, expect, it } from "vitest";

import { SAVED_QUERIES, chooseSaved } from "./saved-queries";

it.each(SAVED_QUERIES)("saves %s, a query the platform client follows", async (name) => {
  const platform = createPlatform({
    url: "http://127.0.0.1:9",
    signInUrl: "http://127.0.0.1:9/api/auth/sign-in",
    connection: "http",
  });

  const method = name
    .split(".")
    .reduce<unknown>(
      (node, part) => (Predicate.hasProperty(node, part) ? node[part] : undefined),
      platform,
    );

  expect(Predicate.hasProperty(method, "watch")).toBe(true);
  await platform.dispose();
});

/** An answer to a query asked with `args`, as JSON. */
const answer = (
  query: string,
  args: string,
  value: ReadonlyArray<MonthBucket> | null = null,
): HeldAnswer => ({ query, args, savedAt: 0, value });

const months = (
  shelf: string,
  ...counts: ReadonlyArray<readonly [month: string, count: number]>
): HeldAnswer =>
  answer(
    "photos.timeline.months",
    JSON.stringify({ shelf }),
    counts.map(([month, count]) => ({ month, count })),
  );

const page = (month: string, span: Partial<PageSpan> = {}, shelf = "timeline"): HeldAnswer =>
  answer(
    "photos.timeline.page",
    JSON.stringify({ shelf, month, paginationOpts: { numItems: 200, cursor: null, ...span } }),
  );

describe("what the next launch shows at once", () => {
  const me = answer("core.auth.sessions.current", "{}");

  it("is the newest months that fill any screen, and nothing a person scrolled to", () => {
    const held = [
      me,
      page("2006-03"),
      page("2026-12"),
      page("2026-11"),
      page("2026-10"),
      months("timeline", ["2026-12", 90], ["2026-11", 110], ["2026-10", 400], ["2006-03", 9]),
    ];

    expect(chooseSaved(held)).toEqual([me, held[2], held[3], held[5]]);
  });

  it("is only the first page of a month, as a launch asks for it", () => {
    const kept = [months("timeline", ["2026-12", 900]), page("2026-12")];

    const held = [...kept, page("2026-12", { endCursor: "a" }), page("2026-12", { cursor: "a" })];

    expect(chooseSaved(held)).toEqual(kept);
  });

  it("leaves out the archive and the trash", () => {
    const held = [months("trash", ["2026-12", 9]), page("2026-12", {}, "archive")];

    expect(chooseSaved(held)).toEqual([]);
  });

  it("keeps a month that arrives before the months do", () => {
    expect(chooseSaved([page("2026-12")])).toEqual([page("2026-12")]);
  });
});
