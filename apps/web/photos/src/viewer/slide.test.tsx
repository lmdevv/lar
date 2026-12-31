import { photo } from "@lar-media/photos-core/testing/collections";
import type { TileState } from "@lar-media/photos-core/tile";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Slide } from "./slide";
import { WHOLE } from "./zoom";

/** What the stage shows of a photo that has no size yet. */
const wordsFor = (state: TileState): string =>
  renderToStaticMarkup(
    <Slide
      tile={photo({ id: "a", state, width: 0, height: 0 })}
      frame={{ width: 400, height: 300 }}
      zoom={WHOLE}
      closeUp={null}
      current
      large
      onDrawn={() => undefined}
    />,
  );

describe("a photo with nothing to draw", () => {
  it("says whether that will change", () => {
    expect(wordsFor("failed")).toContain("This one can&#x27;t be shown");
    expect(wordsFor("processing")).toContain("Not ready yet");
  });
});
