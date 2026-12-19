import type { LyricsOffer } from "@lar-media/player/lyrics";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  CLOSED,
  defaultPanel,
  layoutOf,
  partsOf,
  presentationOf,
  pressedPanel,
} from "./now-playing-layout";
import type { Panel, StageView } from "./now-playing-layout";

const open = (panel: Panel): StageView => ({ open: true, panel });

const closing = (panel: Panel): StageView => ({ open: false, panel });

const panels = fc.constantFrom<Panel>("queue", "lyrics");

const fallbacks = fc.constantFrom<Panel | null>("queue", "lyrics", null);

const views = fc.oneof(fc.constant(CLOSED), panels.map(open), panels.map(closing));

const offers = fc.constantFrom<LyricsOffer>("ready", "loading", "failed", "none", "instrumental");

const defaultsAfter = (answers: readonly LyricsOffer[]): ReadonlyArray<Panel | null> => {
  const shown: Array<Panel | null> = [];
  let previous: Panel | null = null;

  for (const offer of answers) {
    previous = defaultPanel(offer, previous);
    shown.push(previous);
  }

  return shown;
};

describe("presentationOf", () => {
  it("keeps the native sheet on an iPhone and fills the window on an iPad", () => {
    expect(presentationOf("iPhone")).toBe("sheet");
    expect(presentationOf("iPad")).toBe("window");
  });
});

describe("layoutOf", () => {
  it("keeps the native sheet on an iPhone at any width", () => {
    fc.assert(
      fc.property(fc.constantFrom("phone", "tablet", "wide"), fc.boolean(), (width, landscape) => {
        expect(layoutOf("sheet", width, landscape)).toBe("sheet");
      }),
    );
  });

  it("fills a phone-wide Split View window on an iPad with the single column", () => {
    expect(layoutOf("window", "phone", false)).toBe("column");
    expect(layoutOf("window", "phone", true)).toBe("column");
  });

  it("shows two panes only in a wide window on its side", () => {
    expect(layoutOf("window", "wide", true)).toBe("split");
    expect(layoutOf("window", "wide", false)).toBe("column");
    expect(layoutOf("window", "tablet", true)).toBe("column");
  });
});

describe("defaultPanel", () => {
  it("picks the lyrics for a song with words to read, else the queue", () => {
    expect(defaultPanel("ready", "queue")).toBe("lyrics");
    expect(defaultPanel("none", "lyrics")).toBe("queue");
  });

  it("never changes the pane while a lookup is loading", () => {
    fc.assert(
      fc.property(fc.array(offers, { minLength: 1, maxLength: 12 }), (answers) => {
        const shown = defaultsAfter(answers);

        answers.forEach((offer, index) => {
          if (offer === "loading") expect(shown[index]).toBe(shown[index - 1] ?? null);
        });
      }),
    );
  });
});

describe("partsOf", () => {
  it.each(["sheet", "column", "split"] as const)("opens lyrics from the cover on %s", (layout) => {
    expect(partsOf(layout, CLOSED, "ready", "queue").lyricsChip).toBe("glyph");
    expect(partsOf(layout, CLOSED, "loading", null).lyricsChip).toBe("spinner");
    expect(partsOf(layout, CLOSED, "failed", "queue").lyricsChip).toBe("glyph");
    expect(partsOf(layout, CLOSED, "instrumental", "queue").lyricsChip).toBeNull();
    expect(partsOf(layout, CLOSED, "none", "queue").lyricsChip).toBeNull();
  });

  it("offers lyrics on the iPad cover when switching the side pane to Queue", () => {
    expect(partsOf("split", open("lyrics"), "ready", "lyrics").lyricsChip).toBeNull();
    expect(partsOf("split", open("queue"), "ready", "lyrics").lyricsChip).toBe("glyph");
  });

  it("shows a phone exactly what the person opened, in place", () => {
    fc.assert(
      fc.property(views, offers, fallbacks, (view, offer, fallback) => {
        const parts = partsOf("sheet", view, offer, fallback);

        expect(parts.stage).toBe(view);
        expect(parts.morphs).toBe(true);
        expect(parts.side).toBeNull();
      }),
    );
  });

  it("shows a tablet column what the person opened, in place, unless it is lyrics the song lacks", () => {
    fc.assert(
      fc.property(views, offers, fallbacks, (view, offer, fallback) => {
        const parts = partsOf("column", view, offer, fallback);

        const lacking =
          view.open && view.panel === "lyrics" && (offer === "none" || offer === "instrumental");

        expect(parts.stage).toBe(lacking ? CLOSED : view);
        expect(parts.morphs).toBe(!lacking);
        expect(parts.side).toBeNull();
      }),
    );
  });

  it("shows the cover in the column, not an empty panel, when the iPad turns from a fallback pane", () => {
    for (const offer of ["none", "instrumental"] as const) {
      const fallback = defaultPanel(offer, "lyrics");

      expect(partsOf("split", open("lyrics"), offer, fallback).side).toBe("queue");
      expect(partsOf("column", open("lyrics"), offer, fallback)).toEqual({
        stage: CLOSED,
        morphs: false,
        side: null,
        folds: false,
        lyricsChip: null,
        selected: null,
      });
      expect(partsOf("sheet", open("lyrics"), offer, fallback).stage).toEqual(open("lyrics"));
    }
  });

  it("folds the controls in place while the lyrics are open or closing (B12)", () => {
    expect(partsOf("sheet", open("lyrics"), "ready", "lyrics").folds).toBe(true);
    expect(partsOf("column", closing("lyrics"), "ready", "lyrics").folds).toBe(true);
    expect(partsOf("column", open("queue"), "ready", "lyrics").folds).toBe(false);
    expect(partsOf("sheet", CLOSED, "ready", "lyrics").folds).toBe(false);
  });

  it("highlights the open panel in place, and nothing while one closes", () => {
    expect(partsOf("sheet", open("queue"), "ready", "lyrics").selected).toBe("queue");
    expect(partsOf("column", closing("queue"), "ready", "lyrics").selected).toBeNull();
  });

  it("shows the default panel in the side pane until the person picks one (P08)", () => {
    expect(partsOf("split", CLOSED, "ready", "lyrics")).toEqual({
      stage: CLOSED,
      morphs: false,
      side: "lyrics",
      folds: false,
      lyricsChip: null,
      selected: "lyrics",
    });
  });

  it("leaves the side pane empty until the first lyrics answer settles", () => {
    expect(partsOf("split", CLOSED, "loading", null).side).toBeNull();
  });

  it("keeps the cover and never folds the controls beside the side pane", () => {
    fc.assert(
      fc.property(views, offers, fallbacks, (view, offer, fallback) => {
        const parts = partsOf("split", view, offer, fallback);

        expect(parts.stage).toEqual(CLOSED);
        expect(parts.morphs).toBe(false);
        expect(parts.folds).toBe(false);
        expect(parts.selected).toBe(parts.side);
        expect(parts.side === null && fallback !== null).toBe(false);
      }),
    );
  });

  it("moves a panel open in place into the side pane when the iPad turns wide", () => {
    expect(partsOf("split", open("queue"), "ready", "lyrics").side).toBe("queue");
  });

  it("shows the default pane, not a panel still closing in place, when the iPad turns wide", () => {
    expect(partsOf("split", closing("lyrics"), "none", "queue").side).toBe("queue");
  });

  it("falls back from chosen lyrics to the queue for a song with none", () => {
    expect(partsOf("split", open("lyrics"), "none", "queue").side).toBe("queue");
  });

  it("keeps chosen lyrics while they load or to say they failed", () => {
    expect(partsOf("split", open("lyrics"), "loading", "queue").side).toBe("lyrics");
    expect(partsOf("split", open("lyrics"), "failed", "queue").side).toBe("lyrics");
  });
});

describe("pressedPanel", () => {
  it("opens a panel in place, and closes it when pressed again (B03)", () => {
    expect(pressedPanel("sheet", CLOSED, "queue")).toBe("queue");
    expect(pressedPanel("sheet", open("queue"), "queue")).toBeNull();
    expect(pressedPanel("column", open("lyrics"), "queue")).toBe("queue");
    expect(pressedPanel("column", closing("queue"), "queue")).toBe("queue");
  });

  it("switches the side pane to the pressed panel and never empties it", () => {
    fc.assert(
      fc.property(views, panels, panels, (view, panel, fallback) => {
        const next = pressedPanel("split", view, panel);

        expect(next).toBe(panel);
        expect(partsOf("split", next === null ? CLOSED : open(next), "ready", fallback).side).toBe(
          panel,
        );
      }),
    );
  });
});
