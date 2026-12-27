import { describe, expect, it } from "vitest";

import { AlbumId } from "./album";
import { albumList } from "./lists";
import { row, rowsFrom, serverOf } from "./live-pages.testing";

const JULY = Date.UTC(2024, 6, 1);

describe("an album's photos", () => {
  it("stay whole on the screen when one arrives in a page above the last", () => {
    const photos = rowsFrom(JULY, 25, "july");
    const server = serverOf(photos, 10);

    const list = albumList(
      { watch: ({ paginationOpts }) => server.page(null)(paginationOpts) },
      AlbumId.make("trip"),
    );

    const stop = list.subscribe(() => undefined);

    const shown = () =>
      list
        .getSnapshot()
        .tiles.get("2024-07")
        ?.tiles.map(({ id }) => id);

    list.want("grid", [{ month: "2024-07", count: 12 }]);
    expect(shown()).toHaveLength(20);

    server.set([...photos, row("late", JULY + 20_500)]);
    expect(shown()).toEqual(
      server
        .inOrder(null)
        .slice(0, 21)
        .map(({ id }) => id),
    );
    stop();
  });
});
