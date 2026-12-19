import type { ComponentProps } from "react";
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
  segments: [credits, { ...credits, startMs: 570_000, endMs: 600_000, final: true }],
  settings: {},
  duration: 600,
  context: { solo: true, continued: false, episodeNumber: undefined, recent: false },
  paused: false,
  ended: false,
  seekTo: () => undefined,
  play: () => undefined,
  layout: "desktop",
  portraitSession: false,
} as const;

const at = (seconds: number, props: Partial<ComponentProps<typeof SegmentSkip>> = {}) =>
  renderToStaticMarkup(<SegmentSkip {...playback} position={fixedValue(seconds)} {...props} />);

describe("the player's skip button", () => {
  it("never offers a seek through credits, even before a scene", () => {
    expect(at(470)).toBe("");
    expect(at(570)).toBe("");
  });

  it("shows a shortcut for a skippable range and hides weak or disabled offers", () => {
    const recap = { ...credits, kind: "recap" } as const;
    const segments = [recap];

    expect(at(480, { segments })).toContain("Skip recap");
    expect(at(480, { segments })).toContain('aria-keyshortcuts="S"');
    expect(at(480, { segments: [{ ...recap, confidence: 0.5 }] })).toBe("");
    expect(at(480, { segments, enabled: false })).toBe("");
  });
});
