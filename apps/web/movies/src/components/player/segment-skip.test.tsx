import { fixedValue } from "@lar-media/ui/lib/live-value";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { SegmentSkip } from "./segment-skip";

const credits = {
  kind: "credits",
  final: false,
  source: "chapter",
  startMs: 470_000,
  endMs: 510_000,
  confidence: 0.9,
} as const;

const playback = {
  enabled: true,
  settings: {},
  duration: 600,
  context: { solo: true, continued: false, episodeNumber: undefined, recent: false },
  upNext: true,
  paused: false,
  ended: false,
  seekTo: () => undefined,
  play: () => undefined,
  layout: "desktop",
  portraitSession: false,
} as const;

describe("the player's skip button", () => {
  it("offers the next scene, then leaves final credits to Up Next", () => {
    const segments = [credits, { ...credits, startMs: 570_000, endMs: 600_000, final: true }];

    const at = (seconds: number) =>
      renderToStaticMarkup(
        <SegmentSkip {...playback} segments={segments} position={fixedValue(seconds)} />,
      );

    expect(at(469)).toBe("");
    expect(at(470)).toContain("Skip to scene");
    expect(at(507)).toContain('aria-keyshortcuts="S"');
    expect(at(508)).toBe("");
    expect(at(570)).toBe("");
    expect(
      renderToStaticMarkup(
        <SegmentSkip {...playback} segments={segments} position={fixedValue(570)} upNext={false} />,
      ),
    ).toContain("Skip credits");
  });

  it("hides weak detections and disables the offer while editing", () => {
    const position = fixedValue(480);

    expect(
      renderToStaticMarkup(
        <SegmentSkip
          {...playback}
          segments={[{ ...credits, confidence: 0.5 }]}
          position={position}
        />,
      ),
    ).toBe("");
    expect(
      renderToStaticMarkup(
        <SegmentSkip {...playback} enabled={false} segments={[credits]} position={position} />,
      ),
    ).toBe("");
  });
});
