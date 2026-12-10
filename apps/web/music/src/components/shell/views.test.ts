import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { CLOSED, lyricsToggled, nowPlayingToggled, queueChange, shown } from "./views";
import type { NowPlayingState, NowPlayingView } from "./views";

const VIEWS: ReadonlyArray<NowPlayingView | null> = [null, "player", "queue", "lyrics"];

const view = fc.constantFrom(...VIEWS);

/** Any state the app can reach: views shown one after another from closed. */
const reached = fc
  .array(view, { maxLength: 8 })
  .map((views) => views.reduce<NowPlayingState>(shown, CLOSED));

describe("nowPlayingToggled", () => {
  it("opens Now Playing on the cover and closes it from any view", () => {
    expect(nowPlayingToggled(CLOSED).view).toBe("player");

    fc.assert(
      fc.property(reached, (state) => {
        const toggled = nowPlayingToggled(state);

        expect(toggled.view).toBe(state.view === null ? "player" : null);
      }),
    );
  });
});

describe("lyricsToggled", () => {
  it("opens the lyrics, then returns to the view they were opened from", () => {
    fc.assert(
      fc.property(reached, (state) => {
        fc.pre(state.view !== "lyrics");

        const opened = lyricsToggled(state);

        expect(opened.view).toBe("lyrics");
        expect(lyricsToggled(opened).view).toBe(state.view);
      }),
    );
  });

  it("closes Now Playing again when the lyrics key opened it", () => {
    expect(lyricsToggled(lyricsToggled(CLOSED))).toEqual(CLOSED);
  });

  it("returns to the cover when the lyrics were opened from it with their button", () => {
    const cover = shown(CLOSED, "player");

    expect(lyricsToggled(shown(cover, "lyrics")).view).toBe("player");
  });

  it("keeps the view the lyrics came from while they stay open", () => {
    const fromQueue = shown(shown(CLOSED, "queue"), "lyrics");

    expect(shown(fromQueue, "lyrics").beforeLyrics).toBe("queue");
    expect(lyricsToggled(shown(fromQueue, "lyrics")).view).toBe("queue");
  });
});

describe("queueChange", () => {
  it("switches Now Playing to its queue and back to the cover", () => {
    expect(queueChange({ view: "player", panelOpen: false, desktop: true }, true)).toEqual({
      kind: "view",
      view: "queue",
    });
    expect(queueChange({ view: "lyrics", panelOpen: true, desktop: true }, true)).toEqual({
      kind: "view",
      view: "queue",
    });
    expect(queueChange({ view: "queue", panelOpen: false, desktop: false }, true)).toEqual({
      kind: "view",
      view: "player",
    });
  });

  it("opens and closes the desktop panel while Now Playing is closed", () => {
    expect(queueChange({ view: null, panelOpen: false, desktop: true }, true)).toEqual({
      kind: "panel",
      open: true,
    });
    expect(queueChange({ view: null, panelOpen: true, desktop: true }, true)).toEqual({
      kind: "panel",
      open: false,
    });
  });

  it("opens Now Playing on the queue on a phone, which has no panel", () => {
    expect(queueChange({ view: null, panelOpen: false, desktop: false }, true)).toEqual({
      kind: "view",
      view: "queue",
    });
  });

  it("only ever opens the queue when it does not toggle", () => {
    fc.assert(
      fc.property(view, fc.boolean(), fc.boolean(), (current, panelOpen, desktop) => {
        const change = queueChange({ view: current, panelOpen, desktop }, false);

        expect(change).toEqual(
          change.kind === "view" ? { kind: "view", view: "queue" } : { kind: "panel", open: true },
        );
      }),
    );
  });
});
