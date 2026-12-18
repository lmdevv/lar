import { describe, expect, it } from "vitest";

import type { PlacedCue, PlacedElement, PlacedTrack } from "@/playback/subtitle-placement";
import { snappedPosition, SubtitlePlacement } from "@/playback/subtitle-placement";
import type { SubtitleStyle } from "@/playback/subtitle-style";
import { subtitleFontSizePx } from "@/playback/subtitle-style";

import type { CueVideoBox, MeasureCueHeights } from "./use-subtitle-placement";
import { CueLines } from "./use-subtitle-placement";

class FakeCue implements PlacedCue {
  line: LineAndPositionSetting = "auto";
  snapToLines = true;
  readonly vertical: DirectionSetting = "";
  readonly text: string;

  constructor(text: string) {
    this.text = text;
  }
}

class FakeTrack implements PlacedTrack {
  readonly kind = "subtitles";
  mode: TextTrackMode = "showing";
  readonly cues: Array<FakeCue>;
  readonly activeCues: Array<FakeCue> = [];

  constructor(cues: ReadonlyArray<FakeCue>) {
    this.cues = [...cues];
  }
}

class FakeVideo extends EventTarget implements PlacedElement, CueVideoBox {
  clientWidth = 1280;
  clientHeight = 720;
  videoWidth = 1280;
  videoHeight = 720;
  readonly textTracks: EventTarget & Iterable<FakeTrack>;
  readonly ownerDocument: CueVideoBox["ownerDocument"];

  constructor(tracks: ReadonlyArray<FakeTrack>, innerHeight = 720) {
    super();

    this.textTracks = Object.assign(new EventTarget(), {
      *[Symbol.iterator]() {
        yield* tracks;
      },
    });

    this.ownerDocument = {
      documentElement: null,
      defaultView: {
        innerHeight,
        getComputedStyle: () => ({ fontSize: "16px" }),
      },
    };
  }
}

/** Realistic line-height ratio (~1.2x font size) and proportional glyph width (~0.55em). */
const proportionalMeasure: MeasureCueHeights = (cues, { fontPx, widthPx }) => {
  const lineHeight = fontPx * 1.2;
  const charWidth = fontPx * 0.55;

  return cues.map((item) => {
    const lines = item.text.split("\n").reduce((total, line) => {
      const wrapped = Math.max(1, Math.ceil((line.length * charWidth) / widthPx));

      return total + wrapped;
    }, 0);

    return lines * lineHeight;
  });
};

describe("CueLines and subtitle size cue placement", () => {
  it.each<{ readonly size: SubtitleStyle["size"]; readonly expectedFontPx: number }>([
    { size: "small", expectedFontPx: 15.84 },
    { size: "medium", expectedFontPx: 21.6 },
    { size: "large", expectedFontPx: 28.8 },
  ])(
    "lifts cues by enough snapped lines to clear 160px controls at 1280x720 for $size",
    ({ size, expectedFontPx }) => {
      const oneLine = new FakeCue("Short subtitle.");
      const twoLine = new FakeCue("First line.\nSecond line.");
      const track = new FakeTrack([oneLine, twoLine]);
      const video = new FakeVideo([track], 720);
      const cueLines = new CueLines(video, size, proportionalMeasure);
      const placement = new SubtitlePlacement(video, snappedPosition(cueLines));

      const lineHeight = cueLines.lineHeight();

      expect(lineHeight).toBeCloseTo(expectedFontPx * 1.2, 5);
      expect(lineHeight).toBeCloseTo(subtitleFontSizePx(size, 720, 16) * 1.2, 5);

      placement.raise(160);

      const expectedLiftLines = Math.ceil(160 / lineHeight);

      expect(oneLine.line).toBe(-(1 + expectedLiftLines));
      expect(twoLine.line).toBe(-(2 + expectedLiftLines));
      expect(expectedLiftLines * lineHeight).toBeGreaterThanOrEqual(160);

      placement.dispose();
    },
  );

  it("recalculates line height, wrap counts, and cue lines when subtitle size changes", () => {
    // 80 characters at 0.55em: ~700px wide at small (1 line), ~1267px at large (wraps to 2 lines).
    const longCue = new FakeCue("A".repeat(80));
    const shortCue = new FakeCue("Hi.");
    const track = new FakeTrack([shortCue, longCue]);
    const video = new FakeVideo([track], 720);
    // Letterboxed 4:3 picture inside 1280x720 -> picture width = 960px.
    video.videoWidth = 960;
    video.videoHeight = 720;

    const cueLines = new CueLines(video, "medium", proportionalMeasure);
    const placement = new SubtitlePlacement(video, snappedPosition(cueLines));

    placement.raise(160);
    const mediumShortLine = shortCue.line;

    cueLines.setSize("small");
    placement.raise(160);
    const smallShortLine = shortCue.line;
    const smallLongLine = longCue.line;

    cueLines.setSize("large");
    placement.raise(160);
    const largeShortLine = shortCue.line;
    const largeLongLine = longCue.line;

    // Smaller text has shorter line height so it must lift more lines to clear 160px.
    expect(smallShortLine).toBe(-10);
    expect(mediumShortLine).toBe(-8);
    expect(largeShortLine).toBe(-6);

    // At small (15.84px), 80 chars * 0.55em = 696.96px <= 960px (1 line -> same line as shortCue).
    expect(smallLongLine).toBe(-10);
    // At large (28.8px), 80 chars * 0.55em = 1267.2px > 960px (wraps to 2 lines -> 1 line higher).
    expect(largeLongLine).toBe(-7);

    placement.dispose();
  });
});
