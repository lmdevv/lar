import { ARTIST_ARTWORK_MAX_BYTES } from "@lar-media/contracts/artist-artwork";
import { describe, expect, it } from "vitest";

import { artworkFileProblem } from "./artwork-file";

const problemOf = (type: string, size: number) =>
  artworkFileProblem({ type, size }, ARTIST_ARTWORK_MAX_BYTES);

describe("artworkFileProblem", () => {
  it("refuses a file over the server's limit and takes one at it", () => {
    expect(problemOf("image/jpeg", ARTIST_ARTWORK_MAX_BYTES)).toBeNull();
    expect(problemOf("image/jpeg", ARTIST_ARTWORK_MAX_BYTES + 1)).toBe(
      "Choose an image of 12 MB or less.",
    );
  });

  it("refuses an empty file and one of another type", () => {
    expect(problemOf("image/png", 0)).toBe("Choose a JPEG, PNG, or WebP image.");
    expect(problemOf("image/heic", 1024)).toBe("Choose a JPEG, PNG, or WebP image.");
  });

  it("leaves a file of unknown type to the server", () => {
    expect(problemOf("", 1024)).toBeNull();
  });
});
