import { describeFailure } from "@lar-media/ui/lib/failure";
import { pagedStore } from "@lar-media/ui/lib/pages";
import { describe, expect, it } from "vitest";

import { AlbumId } from "@lar-media/photos-core/album";
import { albumList, openLists } from "@lar-media/photos-core/lists";
import type { ViewName } from "@lar-media/photos-core/lists";
import type { PhotoList } from "@lar-media/photos-core/photo-list";
import { row, rowsFrom, serverOf } from "@lar-media/photos-core/testing/live-pages";

const JULY = Date.UTC(2024, 6, 1);

const TRIP = AlbumId.make("trip");

const HOME = AlbumId.make("home");

/** The photos a list shows of July once `count` of them are asked for. */
const julyOf = (list: PhotoList, count: number) => {
  const stop = list.subscribe(() => undefined);

  list.want("grid", [{ month: "2024-07", count }]);

  const tiles = list.getSnapshot().tiles.get("2024-07")?.tiles ?? [];

  stop();

  return tiles;
};

describe("an album's photos", () => {
  it("stay whole on the screen when one arrives in a page above the last", () => {
    const photos = rowsFrom(JULY, 25, "july");
    const server = serverOf(photos, 10);

    const list = albumList(
      { pagedStore },
      { watch: ({ paginationOpts }) => server.page(null)(paginationOpts) },
      TRIP,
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

/** A place with 25 photos of July, ten to a page, whose ids start with its name. */
const placeOf = (name: string) =>
  serverOf(
    rowsFrom(JULY, 25, name).map((each) =>
      // Out of the vault, so that their files say which album they are asked for through.
      Object.assign(each, { inVault: false }),
    ),
    10,
  );

/** The lists of a person with photos in every place, and every call the server was asked with. */
const opened = () => {
  const asked: Array<unknown> = [];

  const shelves = {
    timeline: placeOf("timeline"),
    archive: placeOf("archive"),
    trash: placeOf("trash"),
  };

  const favorites = placeOf("favorites");
  const albums = new Map([TRIP, HOME].map((id) => [id, placeOf(id)]));

  const lists = openLists(
    {
      timeline: {
        months: {
          watch: (args) => {
            asked.push(args);

            return shelves[args.shelf].counts;
          },
        },
        page: {
          watch: (args) => {
            asked.push(args);

            return shelves[args.shelf].page(args.month)(args.paginationOpts);
          },
        },
      },
      favorites: {
        list: {
          watch: (args) => {
            asked.push(args);

            return favorites.page(null)(args.paginationOpts);
          },
        },
      },
      albums: {
        items: {
          watch: (args) => {
            asked.push(args);

            return (albums.get(args.albumId) ?? placeOf("nowhere")).page(null)(args.paginationOpts);
          },
        },
      },
    },
    { pagedStore, describeFailure },
  );

  return { lists, asked };
};

describe("a person's lists", () => {
  it.each<ViewName>(["timeline", "archive", "trash"])("shows the %s from its own shelf", (name) => {
    const { lists, asked } = opened();

    expect(asked).toContainEqual({ shelf: name });
    asked.length = 0;

    const shown = julyOf(lists.of[name], 1);

    expect(shown).toHaveLength(10);
    expect(shown.every(({ id }) => id.startsWith(name))).toBe(true);
    expect(asked).toEqual([
      { shelf: name, month: "2024-07", paginationOpts: { numItems: 200, cursor: null } },
    ]);
  });

  it("pages the favorites in one run, whatever their months", () => {
    const { lists, asked } = opened();
    const shown = julyOf(lists.of.favorites, 12);

    expect(shown).toHaveLength(20);
    expect(shown.every(({ id }) => id.startsWith("favorites"))).toBe(true);
    expect(asked).toContainEqual({ paginationOpts: { numItems: 200, cursor: null } });
  });

  it("pages an album in one run, and asks for its files through it", () => {
    const { lists, asked } = opened();
    const shown = julyOf(lists.inAlbum(TRIP), 12);

    expect(shown).toHaveLength(20);
    expect(shown.every(({ id }) => id.startsWith("trip"))).toBe(true);
    expect(shown.every(({ thumb }) => thumb?.albumId === TRIP)).toBe(true);
    expect(asked).toContainEqual({
      albumId: TRIP,
      paginationOpts: { numItems: 200, cursor: null },
    });
  });

  it("makes an album's list once, and one for each album", () => {
    const { lists } = opened();
    const trip = lists.inAlbum(TRIP);
    const home = lists.inAlbum(HOME);

    expect(home).not.toBe(trip);
    expect(lists.inAlbum(TRIP)).toBe(trip);
    expect(lists.inAlbum(HOME)).toBe(home);
  });
});
