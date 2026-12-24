import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  INITIAL_SUBTITLE_LIFT,
  activeRenderedCues,
  bindSubtitleTrackModes,
  cueNodesFromFragment,
  cueNodesFromText,
  cueRegion,
  pictureInsets,
  resolveSubtitleLift,
} from "./subtitle-cues";
import type { CueDomNode, SubtitleTrackHost } from "./subtitle-cues";

const textNode = (text: string): CueDomNode => ({
  nodeType: 3,
  nodeName: "#text",
  textContent: text,
  childNodes: [],
});

const elementNode = (tag: string, children: ReadonlyArray<CueDomNode>): CueDomNode => ({
  nodeType: 1,
  nodeName: tag,
  textContent: null,
  childNodes: children,
});

const processingNode = (target: string): CueDomNode => ({
  nodeType: 7,
  nodeName: target,
  textContent: "00:01.000",
  childNodes: [],
});

describe("cueNodesFromFragment", () => {
  it("preserves standard inline WebVTT tags and line breaks", () => {
    const fragment = {
      childNodes: [
        textNode("Hello "),
        elementNode("I", [textNode("italic "), elementNode("B", [textNode("bold")])]),
        elementNode("BR", []),
        elementNode("U", [textNode("underlined")]),
        elementNode("RUBY", [textNode("漢"), elementNode("RT", [textNode("かん")])]),
      ],
    };

    expect(cueNodesFromFragment(fragment)).toStrictEqual([
      { kind: "text", text: "Hello " },
      {
        kind: "italic",
        children: [
          { kind: "text", text: "italic " },
          { kind: "bold", children: [{ kind: "text", text: "bold" }] },
        ],
      },
      { kind: "br" },
      { kind: "underline", children: [{ kind: "text", text: "underlined" }] },
      {
        kind: "ruby",
        children: [
          { kind: "text", text: "漢" },
          { kind: "rt", children: [{ kind: "text", text: "かん" }] },
        ],
      },
    ]);
  });

  it("unwraps class and voice spans and drops processing instructions and empty nodes", () => {
    const fragment = {
      childNodes: [
        elementNode("SPAN", [textNode("colored text")]),
        processingNode("timestamp"),
        elementNode("I", []),
        textNode(""),
        elementNode("SCRIPT", [textNode("kept as plain text")]),
      ],
    };

    expect(cueNodesFromFragment(fragment)).toStrictEqual([
      { kind: "text", text: "colored text" },
      { kind: "text", text: "kept as plain text" },
    ]);
  });
});

describe("cueNodesFromText", () => {
  it("returns an empty list for empty text and a single text node otherwise", () => {
    expect(cueNodesFromText("")).toStrictEqual([]);
    expect(cueNodesFromText("Line one\nLine two")).toStrictEqual([
      { kind: "text", text: "Line one\nLine two" },
    ]);
  });
});

describe("cueRegion", () => {
  it("defaults to bottom for auto, missing, and bottom-anchored cues", () => {
    expect(cueRegion({})).toBe("bottom");
    expect(cueRegion({ line: "auto", snapToLines: true })).toBe("bottom");
    expect(cueRegion({ line: -1, snapToLines: true })).toBe("bottom");
    expect(cueRegion({ line: 3, snapToLines: true })).toBe("bottom");
    expect(cueRegion({ line: 80, snapToLines: false })).toBe("bottom");
    expect(cueRegion({ line: Number.NaN, snapToLines: false })).toBe("bottom");
  });

  it("pins cues near the top of the frame to top", () => {
    expect(cueRegion({ line: 0, snapToLines: true })).toBe("top");
    expect(cueRegion({ line: 2, snapToLines: true })).toBe("top");
    expect(cueRegion({ line: 0, snapToLines: false })).toBe("top");
    expect(cueRegion({ line: 25, snapToLines: false })).toBe("top");
    expect(cueRegion({ line: 26, snapToLines: false })).toBe("bottom");
    expect(cueRegion({ line: -1, snapToLines: false })).toBe("bottom");
  });
});

describe("activeRenderedCues", () => {
  it("converts active cues using getCueAsHTML when present and skips empty cues", () => {
    const cues = activeRenderedCues([
      {
        id: "a",
        startTime: 1,
        endTime: 3,
        line: 0,
        snapToLines: true,
        getCueAsHTML: () => ({ childNodes: [elementNode("I", [textNode("Title")])] }),
      },
      {
        id: "empty",
        startTime: 1,
        endTime: 3,
        text: "",
      },
      {
        startTime: 1,
        endTime: 3,
        text: "Plain line",
      },
    ]);

    expect(cues).toStrictEqual([
      {
        key: "a:1:3:0",
        region: "top",
        nodes: [{ kind: "italic", children: [{ kind: "text", text: "Title" }] }],
      },
      {
        key: ":1:3:2",
        region: "bottom",
        nodes: [{ kind: "text", text: "Plain line" }],
      },
    ]);
  });
});

describe("pictureInsets", () => {
  it("computes symmetric pillarbox and letterbox insets and zero for matching aspect ratios", () => {
    expect(
      pictureInsets({ clientWidth: 1280, clientHeight: 720, videoWidth: 1920, videoHeight: 1080 }),
    ).toStrictEqual({ top: 0, right: 0, bottom: 0, left: 0 });

    // 4:3 picture inside 16:9 box: 960x720 picture, 160px side bars.
    expect(
      pictureInsets({ clientWidth: 1280, clientHeight: 720, videoWidth: 1440, videoHeight: 1080 }),
    ).toStrictEqual({ top: 0, right: 160, bottom: 0, left: 160 });

    // 2:1 picture inside 16:9 box: 1280x640 picture, 40px top/bottom bars.
    expect(
      pictureInsets({ clientWidth: 1280, clientHeight: 720, videoWidth: 2000, videoHeight: 1000 }),
    ).toStrictEqual({ top: 40, right: 0, bottom: 40, left: 0 });

    expect(
      pictureInsets({ clientWidth: 0, clientHeight: 720, videoWidth: 1920, videoHeight: 1080 }),
    ).toStrictEqual({ top: 0, right: 0, bottom: 0, left: 0 });
  });

  it("always produces non-negative symmetric insets smaller than the box", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 4000 }),
        fc.integer({ min: 1, max: 4000 }),
        fc.integer({ min: 1, max: 4000 }),
        fc.integer({ min: 1, max: 4000 }),
        (clientWidth, clientHeight, videoWidth, videoHeight) => {
          const insets = pictureInsets({ clientWidth, clientHeight, videoWidth, videoHeight });

          expect(insets.left).toBe(insets.right);
          expect(insets.top).toBe(insets.bottom);
          expect(insets.left).toBeGreaterThanOrEqual(0);
          expect(insets.top).toBeGreaterThanOrEqual(0);
          expect(insets.left * 2).toBeLessThan(clientWidth);
          expect(insets.top * 2).toBeLessThan(clientHeight);
        },
      ),
    );
  });
});

describe("resolveSubtitleLift", () => {
  it("lifts while controls are up, holds until active cues end, and lowers on cue change", () => {
    const first = { text: "First" };
    const second = { text: "Second" };

    const raised = resolveSubtitleLift(INITIAL_SUBTITLE_LIFT, 120, [first]);

    expect(raised.liftPx).toBe(120);

    // Controls hide while `first` is still active: keep the raised offset.
    const held = resolveSubtitleLift(raised, 0, [first]);

    expect(held).toBe(raised);
    expect(held.liftPx).toBe(120);

    // `first` ends: lower immediately.
    const cleared = resolveSubtitleLift(held, 0, []);

    expect(cleared).toBe(INITIAL_SUBTITLE_LIFT);

    // Seeking directly to `second` while controls are hidden lowers immediately.
    const sought = resolveSubtitleLift(held, 0, [second]);

    expect(sought).toBe(INITIAL_SUBTITLE_LIFT);
  });

  it("lowers immediately when controls hide with no active cues", () => {
    const raisedEmpty = resolveSubtitleLift(INITIAL_SUBTITLE_LIFT, 100, []);

    expect(raisedEmpty.liftPx).toBe(100);
    expect(resolveSubtitleLift(raisedEmpty, 0, [])).toBe(INITIAL_SUBTITLE_LIFT);
  });
});

interface FakeTrack {
  readonly id: string;
  mode: TextTrackMode;
  writes: number;
}

const makeTrack = (id: string, initial: TextTrackMode = "disabled"): FakeTrack => {
  let current = initial;

  const track: FakeTrack = {
    id,
    writes: 0,
    get mode() {
      return current;
    },
    set mode(next: TextTrackMode) {
      track.writes += 1;
      current = next;
    },
  };

  return track;
};

class FakeTrackList extends EventTarget implements ArrayLike<FakeTrack> {
  [index: number]: FakeTrack;
  length = 0;

  constructor(initial: ReadonlyArray<FakeTrack>) {
    super();

    for (const track of initial) this.add(track);
  }

  add(track: FakeTrack): void {
    this[this.length] = track;
    this.length += 1;
  }
}

class FakeVideoHost extends EventTarget implements SubtitleTrackHost {
  readonly textTracks: FakeTrackList;

  constructor(tracks: ReadonlyArray<FakeTrack>) {
    super();
    this.textTracks = new FakeTrackList(tracks);
  }
}

describe("bindSubtitleTrackModes", () => {
  it("keeps the selected track hidden in-page and reconciles change and loadedmetadata flips", () => {
    const en = makeTrack("en", "showing");
    const fr = makeTrack("fr", "disabled");
    const video = new FakeVideoHost([en, fr]);

    const stop = bindSubtitleTrackModes(video, "en", false);

    expect(en.mode).toBe("hidden");
    expect(fr.mode).toBe("disabled");
    expect(en.writes).toBe(1);
    expect(fr.writes).toBe(0);

    // A second reconcile with no mode change writes nothing.
    video.textTracks.dispatchEvent(new Event("change"));
    expect(en.writes).toBe(1);
    expect(fr.writes).toBe(0);

    // Browser native caption menu flips a track back to showing.
    en.mode = "showing";
    fr.mode = "showing";
    video.textTracks.dispatchEvent(new Event("change"));
    expect(en.mode).toBe("hidden");
    expect(fr.mode).toBe("disabled");

    // Safari OS Accessibility auto-selection runs on loadedmetadata.
    en.mode = "showing";
    video.dispatchEvent(new Event("loadedmetadata"));
    expect(en.mode).toBe("hidden");

    // Late-added track gets disabled unless selected.
    const es = makeTrack("es", "showing");
    video.textTracks.add(es);
    video.textTracks.dispatchEvent(new Event("addtrack"));
    expect(es.mode).toBe("disabled");

    stop();

    en.mode = "showing";
    video.textTracks.dispatchEvent(new Event("change"));
    expect(en.mode).toBe("showing");
  });

  it("disables every track when selectedTrackId is null", () => {
    const en = makeTrack("en", "showing");
    const video = new FakeVideoHost([en]);

    const stop = bindSubtitleTrackModes(video, null, false);

    expect(en.mode).toBe("disabled");
    stop();
  });

  it("shows the selected track in native mode without overriding native picker changes", () => {
    const en = makeTrack("en", "hidden");
    const fr = makeTrack("fr", "disabled");
    const video = new FakeVideoHost([en, fr]);

    const stop = bindSubtitleTrackModes(video, "en", true);

    expect(en.mode).toBe("showing");
    expect(fr.mode).toBe("disabled");

    // User switches caption track inside iOS fullscreen or AirPlay picker.
    en.mode = "disabled";
    fr.mode = "showing";
    video.textTracks.dispatchEvent(new Event("change"));
    video.dispatchEvent(new Event("loadedmetadata"));

    expect(en.mode).toBe("disabled");
    expect(fr.mode).toBe("showing");

    stop();
  });
});
