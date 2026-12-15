import type { LyricsOffer } from "@lar-media/player/lyrics";
import { describe, expect, it } from "vitest";

import { defaultPanel } from "./now-playing-layout";
import type { Panel } from "./now-playing-layout";
import { INSPECTOR_START, pickTab, pressPanel, setOpen, shownTab } from "./inspector";
import type { InspectorTab } from "./inspector";

describe("shownTab", () => {
  it("follows the song until a tab is picked, and shows the queue before any answer", () => {
    expect(shownTab(null, "ready", "lyrics")).toBe("lyrics");
    expect(shownTab(null, "loading", null)).toBe("queue");
  });

  it("keeps picked lyrics that are loading or failed, which say so themselves", () => {
    expect(shownTab("lyrics", "loading", null)).toBe("lyrics");
    expect(shownTab("lyrics", "failed", "queue")).toBe("lyrics");
  });

  it("falls back to the queue from picked lyrics the song lacks", () => {
    expect(shownTab("lyrics", "none", null)).toBe("queue");
  });

  it("falls back from picked lyrics the song lacks, and returns for a song that has them", () => {
    for (const offer of ["none", "instrumental"] satisfies LyricsOffer[]) {
      expect(shownTab("lyrics", offer, "queue")).toBe("queue");
    }

    expect(shownTab("lyrics", "ready", "lyrics")).toBe("lyrics");
  });

  it("keeps the queue or About whatever the song's lyrics", () => {
    expect(shownTab("queue", "ready", "lyrics")).toBe("queue");
    expect(shownTab("about", "none", "queue")).toBe("about");
  });

  it("shows the queue while a Jam song is hidden, then returns to the picked tab", () => {
    expect(shownTab("about", "none", null, true)).toBe("queue");
    expect(shownTab("about", "ready", "lyrics", false)).toBe("about");
  });
});

const tabsThrough = (
  picked: InspectorTab | null,
  offers: ReadonlyArray<LyricsOffer>,
): ReadonlyArray<InspectorTab> => {
  let settled: Panel | null = null;

  return offers.map((offer) => {
    settled = defaultPanel(offer, settled);

    return shownTab(picked, offer, settled);
  });
};

describe("the tab across songs", () => {
  it("holds the lyrics through the next song's lookup", () => {
    expect(tabsThrough(null, ["ready", "loading", "ready"])).toEqual([
      "lyrics",
      "lyrics",
      "lyrics",
    ]);
  });
});

describe("the panel's open state", () => {
  it("starts open beside the content and closed over it", () => {
    expect(INSPECTOR_START.open).toEqual({ pane: true, sheet: false });
  });

  it("keeps each placement's answer through a rotation", () => {
    const hidden = setOpen(INSPECTOR_START, "pane", false);

    expect(hidden.open).toEqual({ pane: false, sheet: false });
    expect(setOpen(hidden, "sheet", true).open).toEqual({ pane: false, sheet: true });
  });
});

describe("pressPanel", () => {
  it("opens a closed panel on the button's tab", () => {
    const pressed = pressPanel(INSPECTOR_START, "sheet", "queue", "lyrics");

    expect(pressed.open.sheet).toBe(true);
    expect(pressed.picked).toBe("lyrics");
  });

  it("opens a hidden panel even when that tab was showing before", () => {
    const pressed = pressPanel(setOpen(INSPECTOR_START, "pane", false), "pane", "queue", "queue");

    expect(pressed.open.pane).toBe(true);
  });

  it("switches an open panel to the other button's tab", () => {
    const pressed = pressPanel(INSPECTOR_START, "pane", "lyrics", "queue");

    expect(pressed.open.pane).toBe(true);
    expect(pressed.picked).toBe("queue");
  });

  it("hides the panel when the lit button is pressed, keeping the tab", () => {
    const picked = pickTab(INSPECTOR_START, "queue");
    const pressed = pressPanel(picked, "pane", "queue", "queue");

    expect(pressed.open.pane).toBe(false);
    expect(pressed.picked).toBe("queue");
  });
});
