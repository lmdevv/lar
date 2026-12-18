import { describe, expect, it } from "@effect/vitest";
import { TitleId } from "@lar-media/contracts/ids";
import { resolveExtras } from "./scan-extras.ts";

const first = TitleId.make("one");

const second = TitleId.make("two");

const clips = (...paths: string[]) => new Map(paths.map((path) => [path, null] as const));

describe("resolving local extras", () => {
  it("uses the matching stem in a shared directory and detaches a clip whose owner became ambiguous", () => {
    const parents = new Map([
      ["/films/A.mp4", first],
      ["/films/B.mp4", second],
      ["/films/Extras/Cut.mp4", first],
      ["/films-other/C.mp4", second],
    ]);

    const result = resolveExtras(
      "/films",
      parents,
      clips(
        "/films/Extras/Cut.mp4",
        "/films/A-trailer.mp4",
        "/films/Trailers/Teaser.mp4",
        "/films/B-sample.mp4",
        "/films-other/C-trailer.mp4",
      ),
    );

    expect(result.items).toEqual([expect.objectContaining({ titleId: first, kind: "trailer" })]);
    expect(result.detached).toEqual(["/films/Extras/Cut.mp4"]);
  });

  it("combines episodes of one show and isolates season clips and nested samples", () => {
    const parents = new Map([
      ["/tv/Show/Season 02/Show S02E01.mp4", first],
      ["/tv/Show/Specials/01 Reunion.mp4", first],
    ]);

    const result = resolveExtras(
      "/tv",
      parents,
      clips(
        "/tv/Show/Interviews/Cast.mp4",
        "/tv/Show/Season 02/Featurettes/Set.mp4",
        "/tv/Show/Extras/sample.mp4",
        "/tv/Show/Season 03/Extras/Other.mp4",
      ),
    );

    expect(result.items.map(({ kind, seasonNumber }) => [kind, seasonNumber])).toEqual([
      ["interview", null],
      ["featurette", 2],
    ]);
  });

  it("does not rewrite an unchanged attachment", () => {
    const path = "/films/Movie/Trailers/Preview.mp4";

    const parents = new Map([
      ["/films/Movie/Movie.mp4", first],
      [path, first],
    ]);

    expect(resolveExtras("/films", parents, clips(path))).toEqual({ items: [], detached: [] });
  });
});
