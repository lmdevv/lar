import { fixedValue } from "@lar-media/ui/lib/live-value";
import * as fc from "fast-check";
import type { RefObject } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { ChapterPopover } from "./chapter-popover";
import { EpisodePopover } from "./episode-popover";
import { KeyHintProvider } from "./key-hint";
import { PlayerButton, PlayerControls, Scrubber } from "./player-controls";
import type { PlayerControlHotkeys, ScrubberTrim } from "./player-controls";
import { TRIM_MIN_GAP_MS, buildTrimHandleProps, clampTrimRange } from "./scrubber-trim";
import type {
  TrimDragState,
  TrimKeyEvent,
  TrimPointerEvent,
  TrimRange,
  TrimTrackMeasure,
} from "./scrubber-trim";
import { SubtitleDelay } from "./subtitle-delay";
import { TrackPanel, TrackPopover } from "./track-popover";

const noop = (): void => undefined;

const HOTKEYS: PlayerControlHotkeys = {
  playPause: { hotkey: "Space", alternatives: ["K"] },
  back: "J",
  forward: "L",
  mute: "M",
  next: "Shift+N",
  room: "W",
  fullscreen: "F",
};

describe("PlayerButton", () => {
  it("highlights on aria-expanded and data-active instead of data-popup-open", () => {
    const html = renderToStaticMarkup(<PlayerButton aria-label="Sleep timer" active />);

    expect(html).toContain("aria-expanded:before:opacity-100");
    expect(html).toContain("data-active:before:opacity-100");
    expect(html).not.toContain("data-popup-open");
    expect(html).toContain('data-active="true"');
  });
});

describe("PlayerControls", () => {
  it("leaves aria-keyshortcuts off built-in buttons when hotkeys are omitted", () => {
    const html = renderToStaticMarkup(
      <PlayerControls
        title="Alien"
        playing
        position={fixedValue(30)}
        duration={120}
        onPlayPause={noop}
        onSeek={noop}
        onMuteChange={noop}
        onNext={noop}
        onRoom={noop}
        onFullscreen={noop}
      />,
    );

    expect(html).not.toContain("aria-keyshortcuts");
  });

  it("attaches aria-keyshortcuts to every built-in button with a hotkey and to TrackPopover", () => {
    const html = renderToStaticMarkup(
      <KeyHintProvider>
        <PlayerControls
          title="Alien"
          playing
          position={fixedValue(30)}
          duration={120}
          volume={0.5}
          hotkeys={HOTKEYS}
          tracks={
            <TrackPopover
              label="Audio, subtitles, and quality"
              trigger={<PlayerButton aria-label="Audio, subtitles, and quality" />}
              hint={{ hotkey: "C", label: "Subtitles", side: "top", className: "dark" }}
              choices={[
                {
                  id: "subtitles",
                  label: "Subtitles",
                  options: [{ id: "off", label: "Off" }],
                  value: "off",
                  onValueChange: noop,
                },
              ]}
            />
          }
          onPlayPause={noop}
          onSeek={noop}
          onMuteChange={noop}
          onVolumeChange={noop}
          onNext={noop}
          onRoom={noop}
          onFullscreen={noop}
        />
      </KeyHintProvider>,
    );

    expect(html).toMatch(/aria-label="Pause"[^>]*aria-keyshortcuts="Space K"/u);
    expect(html).toMatch(/aria-label="Back 10 seconds"[^>]*aria-keyshortcuts="J"/u);
    expect(html).toMatch(/aria-label="Forward 10 seconds"[^>]*aria-keyshortcuts="L"/u);
    expect(html).toMatch(/aria-label="Mute"[^>]*aria-keyshortcuts="M"/u);
    expect(html).toMatch(/aria-label="Next episode"[^>]*aria-keyshortcuts="Shift\+N"/u);
    expect(html).toMatch(/aria-label="Audio, subtitles, and quality"[^>]*aria-keyshortcuts="C"/u);
    expect(html).toMatch(/aria-label="Watch together"[^>]*aria-keyshortcuts="W"/u);
    expect(html).toMatch(/aria-label="Full screen"[^>]*aria-keyshortcuts="F"/u);
  });

  it("updates Play and Unmute labels when paused and muted", () => {
    const html = renderToStaticMarkup(
      <PlayerControls
        title="Alien"
        playing={false}
        muted
        position={fixedValue(30)}
        duration={120}
        hotkeys={HOTKEYS}
        onPlayPause={noop}
        onSeek={noop}
        onMuteChange={noop}
      />,
    );

    expect(html).toMatch(/aria-label="Play"[^>]*aria-keyshortcuts="Space K"/u);
    expect(html).toMatch(/aria-label="Unmute"[^>]*aria-keyshortcuts="M"/u);
  });
});

describe("EpisodePopover", () => {
  const baseProps = {
    seasons: [{ seasonNumber: 1, name: "Season 1" }],
    seasonNumber: 1,
    onSeasonChange: noop,
    episodes: [{ id: "ep-1", episodeNumber: 1, title: "Pilot", available: true }],
    currentId: "ep-1",
    onSelect: noop,
    onOpenChange: noop,
    trigger: <PlayerButton aria-label="Episodes" />,
  };

  it("attaches aria-keyshortcuts when hint is provided and omits it otherwise", () => {
    const closedWithHint = renderToStaticMarkup(
      <EpisodePopover
        {...baseProps}
        open={false}
        hint={{ hotkey: "E", label: "Episodes", side: "top", className: "dark" }}
      />,
    );

    expect(closedWithHint).toMatch(/aria-label="Episodes"[^>]*aria-keyshortcuts="E"/u);
    expect(closedWithHint).toContain('aria-haspopup="dialog"');
    expect(closedWithHint).not.toContain('disabled=""');

    const openWithHint = renderToStaticMarkup(
      <EpisodePopover
        {...baseProps}
        open
        hint={{ hotkey: "E", label: "Episodes", side: "top", className: "dark" }}
      />,
    );

    expect(openWithHint).toMatch(/aria-label="Episodes"[^>]*aria-keyshortcuts="E"/u);
    expect(openWithHint).not.toContain('disabled=""');

    const withoutHint = renderToStaticMarkup(<EpisodePopover {...baseProps} open={false} />);

    expect(withoutHint).not.toContain("aria-keyshortcuts");
    expect(withoutHint).toContain('aria-haspopup="dialog"');
  });
});

describe("ChapterPopover", () => {
  const chapters = [{ id: "ch-1", title: "Opening", startSeconds: 0, thumbnail: null }];

  it("supports hint and controlled open while keeping uncontrolled usage", () => {
    const uncontrolled = renderToStaticMarkup(
      <ChapterPopover
        trigger={<PlayerButton aria-label="Chapters" />}
        chapters={chapters}
        currentId="ch-1"
        onSelect={noop}
      />,
    );

    expect(uncontrolled).not.toContain("aria-keyshortcuts");
    expect(uncontrolled).toContain('aria-haspopup="dialog"');

    const controlledClosed = renderToStaticMarkup(
      <ChapterPopover
        trigger={<PlayerButton aria-label="Chapters" />}
        open={false}
        onOpenChange={noop}
        hint={{ hotkey: "H", label: "Chapters", side: "top", className: "dark" }}
        chapters={chapters}
        currentId="ch-1"
        onSelect={noop}
      />,
    );

    expect(controlledClosed).toMatch(/aria-label="Chapters"[^>]*aria-keyshortcuts="H"/u);
    expect(controlledClosed).toContain('aria-haspopup="dialog"');
    expect(controlledClosed).not.toContain('disabled=""');

    const controlledOpen = renderToStaticMarkup(
      <ChapterPopover
        trigger={<PlayerButton aria-label="Chapters" />}
        open
        onOpenChange={noop}
        hint={{ hotkey: "H", label: "Chapters", side: "top", className: "dark" }}
        chapters={chapters}
        currentId="ch-1"
        onSelect={noop}
      />,
    );

    expect(controlledOpen).toMatch(/aria-label="Chapters"[^>]*aria-keyshortcuts="H"/u);
    expect(controlledOpen).toContain('aria-haspopup="dialog"');
    expect(controlledOpen).not.toContain('disabled=""');
  });
});

describe("TrackPopover", () => {
  const choices = [
    {
      id: "subtitles",
      label: "Subtitles",
      options: [{ id: "off", label: "Off" }],
      value: "off",
      onValueChange: noop,
    },
  ];

  it("supports controlled open in popover and sheet modes without breaking uncontrolled usage", () => {
    const uncontrolled = renderToStaticMarkup(
      <TrackPopover
        label="Audio and subtitles"
        trigger={<PlayerButton aria-label="Audio and subtitles" />}
        choices={choices}
      />,
    );

    expect(uncontrolled).toContain('aria-haspopup="dialog"');
    expect(uncontrolled).not.toContain("aria-keyshortcuts");

    const controlledOpen = renderToStaticMarkup(
      <TrackPopover
        label="Audio and subtitles"
        trigger={<PlayerButton aria-label="Audio and subtitles" />}
        open
        onOpenChange={noop}
        onClose={noop}
        hint={{ hotkey: "C", label: "Audio and subtitles", side: "top", className: "dark" }}
        choices={choices}
      />,
    );

    expect(controlledOpen).toMatch(/aria-label="Audio and subtitles"[^>]*aria-keyshortcuts="C"/u);
    expect(controlledOpen).toContain('aria-haspopup="dialog"');
    expect(controlledOpen).not.toContain('disabled=""');

    const controlledSheet = renderToStaticMarkup(
      <TrackPopover
        sheet
        label="Audio and subtitles"
        trigger={<PlayerButton aria-label="Audio and subtitles" />}
        open
        onOpenChange={noop}
        onClose={noop}
        choices={choices}
      />,
    );

    expect(controlledSheet).toContain('aria-label="Audio and subtitles"');
    expect(controlledSheet).toContain('aria-haspopup="dialog"');
  });
});

describe("TrackPanel", () => {
  it("renders a full-width footer pinned below the columns row when provided", () => {
    const html = renderToStaticMarkup(
      <TrackPanel
        choices={[
          {
            id: "audio",
            label: "Audio",
            options: [{ id: "en", label: "English" }],
            value: "en",
            onValueChange: noop,
          },
          {
            id: "subtitles",
            label: "Subtitles",
            options: [{ id: "off", label: "Off" }],
            value: "off",
            onValueChange: noop,
          },
        ]}
        footer={<span>Subtitle tools</span>}
      />,
    );

    expect(html).toContain('data-slot="track-panel"');
    expect(html).toContain('data-slot="track-panel-footer"');
    expect(html).toContain("Subtitle tools");
    expect(html).toContain("flex-col");
  });

  it("omits the footer bar when footer is not provided", () => {
    const html = renderToStaticMarkup(
      <TrackPanel
        choices={[
          {
            id: "subtitles",
            label: "Subtitles",
            options: [{ id: "off", label: "Off" }],
            value: "off",
            onValueChange: noop,
          },
        ]}
      />,
    );

    expect(html).not.toContain('data-slot="track-panel-footer"');
  });
});

describe("SubtitleDelay", () => {
  it("renders compact inline layout with KeyHint aria-keyshortcuts, icon-only Reset, and no Delay label or inline keycaps", () => {
    const html = renderToStaticMarkup(
      <SubtitleDelay
        layout="inline"
        value="0.0"
        unavailable="Subtitles are off"
        resettable={false}
        earlierHotkey="G"
        laterHotkey="H"
        onEarlier={noop}
        onLater={noop}
        onReset={noop}
        onEntry={noop}
      />,
    );

    expect(html).toContain('data-slot="subtitle-delay"');
    expect(html).toContain('aria-label="Subtitle delay"');
    expect(html).toMatch(/aria-label="Earlier"[^>]*aria-keyshortcuts="G"/u);
    expect(html).toMatch(/aria-label="Later"[^>]*aria-keyshortcuts="H"/u);
    expect(html).toContain('aria-label="Subtitle delay in seconds"');
    expect(html).not.toContain('data-slot="keys"');
    expect(html).not.toContain(">G</kbd>");
    expect(html).not.toContain(">H</kbd>");
    expect(html).not.toContain(">Delay<");
    expect(html).toContain('aria-label="Reset"');
    expect(html).toContain('title="Reset delay"');
    expect(html).not.toContain(">Reset</button>");
    expect(html).toContain("Subtitles are off");
  });

  it("omits aria-keyshortcuts in inline layout when earlierHotkey and laterHotkey are undefined", () => {
    const html = renderToStaticMarkup(
      <SubtitleDelay
        layout="inline"
        value="+0.5"
        resettable
        onEarlier={noop}
        onLater={noop}
        onReset={noop}
        onEntry={noop}
      />,
    );

    expect(html).not.toContain('data-slot="keys"');
    expect(html).not.toContain("aria-keyshortcuts");
    expect(html).toContain('value="+0.5"');
  });

  it("keeps Delay label, inline keycaps, and text Reset in column layout", () => {
    const html = renderToStaticMarkup(
      <SubtitleDelay
        layout="column"
        value="0.0"
        resettable
        earlierHotkey="G"
        laterHotkey="H"
        onEarlier={noop}
        onLater={noop}
        onReset={noop}
        onEntry={noop}
      />,
    );

    expect(html).toContain(">Delay</span>");
    expect(html).toContain(">G</kbd>");
    expect(html).toContain(">H</kbd>");
    expect(html).toContain(">Reset</button>");
  });
});

const keyboardEvent = (key: string, shiftKey = false) => {
  const preventDefault = vi.fn();
  const stopPropagation = vi.fn();

  const event: TrimKeyEvent = {
    key,
    shiftKey,
    preventDefault,
    stopPropagation,
  };

  return { event, preventDefault, stopPropagation };
};

const pointerEvent = ({
  clientX,
  pointerId = 1,
  button = 0,
  pointerType = "mouse",
  capture = { captured: false },
}: {
  readonly clientX: number;
  readonly pointerId?: number;
  readonly button?: number;
  readonly pointerType?: string;
  readonly capture?: { captured: boolean };
}) => {
  const preventDefault = vi.fn();
  const stopPropagation = vi.fn();
  const focus = vi.fn();

  const setPointerCapture = vi.fn(() => {
    capture.captured = true;
  });

  const releasePointerCapture = vi.fn(() => {
    capture.captured = false;
  });

  const hasPointerCapture = vi.fn(() => capture.captured);

  const event: TrimPointerEvent = {
    clientX,
    pointerId,
    button,
    pointerType,
    preventDefault,
    stopPropagation,
    currentTarget: {
      focus,
      setPointerCapture,
      releasePointerCapture,
      hasPointerCapture,
    },
  };

  return {
    event,
    preventDefault,
    stopPropagation,
    setPointerCapture,
    releasePointerCapture,
  };
};

describe("Scrubber", () => {
  it("colors intro, credits, and untyped segments with matte tokens", () => {
    const html = renderToStaticMarkup(
      <Scrubber
        position={30}
        duration={120}
        onSeek={noop}
        segments={[
          { startMs: 5_000, endMs: 20_000, kind: "intro" },
          { startMs: 100_000, endMs: 120_000, kind: "credits" },
          { startMs: 40_000, endMs: 50_000 },
        ]}
      />,
    );

    expect(html).toContain("bg-segment-intro/70");
    expect(html).toContain("bg-segment-credits/70");
    expect(html).toContain("bg-text/60");
  });

  it("renders Segment start and Segment end handles and trim overlay on the track", () => {
    const html = renderToStaticMarkup(
      <Scrubber
        position={20}
        duration={120}
        onSeek={noop}
        trim={{
          startMs: 10_000,
          endMs: 40_000,
          kind: "intro",
          onChange: noop,
        }}
      />,
    );

    expect(html).toContain('data-slot="scrubber-trim-range"');
    expect(html).toContain("border-segment-intro bg-segment-intro/35");
    expect(html).toContain('aria-label="Segment start"');
    expect(html).toContain('aria-label="Segment end"');
    expect(html).toContain('role="slider"');
    expect(html).toContain('aria-valuemin="0"');
    expect(html).toContain('aria-valuemax="120"');
    expect(html).toContain('aria-valuenow="10"');
    expect(html).toContain('aria-valuenow="40"');
    expect(html).toContain('aria-valuetext="0:10"');
    expect(html).toContain('aria-valuetext="0:40"');
    expect(html).toContain("h-4.5 w-1.75");

    const creditsHtml = renderToStaticMarkup(
      <PlayerControls
        title="Alien"
        playing
        position={fixedValue(20)}
        duration={120}
        onPlayPause={noop}
        onSeek={noop}
        scrub={{
          trim: {
            startMs: 90_000,
            endMs: 115_000,
            kind: "credits",
            onChange: noop,
          },
        }}
      />,
    );

    expect(creditsHtml).toContain("border-segment-credits bg-segment-credits/35");
    expect(creditsHtml).toContain('aria-label="Segment start"');
    expect(creditsHtml).toContain('aria-label="Segment end"');
  });

  it("fires onChange on keyboard arrow and page nudges and stops propagation", () => {
    const changes: TrimRange[] = [];

    const trim: ScrubberTrim = {
      startMs: 10_000,
      endMs: 40_000,
      kind: "intro",
      onChange: (range) => changes.push(range),
    };

    const trackRef: RefObject<TrimTrackMeasure | null> = { current: null };
    const dragRef: RefObject<TrimDragState | null> = { current: null };

    const startProps = buildTrimHandleProps({
      edge: "start",
      trim,
      duration: 120,
      trackRef,
      dragRef,
    });

    const endProps = buildTrimHandleProps({
      edge: "end",
      trim,
      duration: 120,
      trackRef,
      dragRef,
    });

    const right = keyboardEvent("ArrowRight");
    startProps.onKeyDown(right.event);
    expect(right.preventDefault).toHaveBeenCalledTimes(1);
    expect(right.stopPropagation).toHaveBeenCalledTimes(1);

    const fineLeft = keyboardEvent("ArrowLeft", true);
    startProps.onKeyDown(fineLeft.event);

    const pageUp = keyboardEvent("PageUp");
    endProps.onKeyDown(pageUp.event);

    const pageDown = keyboardEvent("PageDown");
    endProps.onKeyDown(pageDown.event);

    expect(changes).toEqual([
      { startMs: 10_500, endMs: 40_000 },
      { startMs: 9_900, endMs: 40_000 },
      { startMs: 10_000, endMs: 45_000 },
      { startMs: 10_000, endMs: 35_000 },
    ]);
  });

  it("fires onChange during pointer drag, enforces minimum gap, and calls onCommit on release", () => {
    const changes: TrimRange[] = [];
    const commits: TrimRange[] = [];

    const trim: ScrubberTrim = {
      startMs: 10_000,
      endMs: 40_000,
      kind: "intro",
      onChange: (range) => changes.push(range),
      onCommit: (range) => commits.push(range),
    };

    const trackRef: RefObject<TrimTrackMeasure | null> = {
      current: {
        getBoundingClientRect: () => ({ left: 100, width: 200 }),
      },
    };

    const dragRef: RefObject<TrimDragState | null> = { current: null };

    const startProps = buildTrimHandleProps({
      edge: "start",
      trim,
      duration: 100,
      trackRef,
      dragRef,
    });

    const capture = { captured: false };
    const down = pointerEvent({ clientX: 120, pointerId: 7, capture });
    startProps.onPointerDown(down.event);
    expect(down.preventDefault).toHaveBeenCalledTimes(1);
    expect(down.stopPropagation).toHaveBeenCalledTimes(1);
    expect(down.setPointerCapture).toHaveBeenCalledWith(7);

    // Move to 25% of 100s = 25_000ms.
    const mid = pointerEvent({ clientX: 150, pointerId: 7, capture });
    startProps.onPointerMove(mid.event);
    expect(mid.stopPropagation).toHaveBeenCalledTimes(1);

    // Try to cross past endMs (40_000ms) -> clamped to endMs - 2_000ms = 38_000ms.
    const pastEnd = pointerEvent({ clientX: 250, pointerId: 7, capture });
    startProps.onPointerMove(pastEnd.event);

    const up = pointerEvent({ clientX: 250, pointerId: 7, capture });
    startProps.onPointerUp(up.event);
    expect(up.stopPropagation).toHaveBeenCalledTimes(1);
    expect(up.releasePointerCapture).toHaveBeenCalledWith(7);

    expect(changes).toEqual([
      { startMs: 25_000, endMs: 40_000 },
      { startMs: 38_000, endMs: 40_000 },
    ]);
    expect(commits).toEqual([{ startMs: 38_000, endMs: 40_000 }]);
  });

  it("keeps trimmed ranges within bounds and separated by at least the minimum gap", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: TRIM_MIN_GAP_MS, max: 600_000 }),
        fc.constantFrom("start" as const, "end" as const),
        fc.integer({ min: -50_000, max: 650_000 }),
        (durationMs, edge, targetMs) => {
          const initial: TrimRange = {
            startMs: Math.floor(durationMs * 0.25),
            endMs: Math.max(
              Math.floor(durationMs * 0.25) + TRIM_MIN_GAP_MS,
              Math.min(durationMs, Math.floor(durationMs * 0.75)),
            ),
          };

          const boundedInitial: TrimRange =
            initial.endMs > durationMs ? { startMs: 0, endMs: durationMs } : initial;

          const next = clampTrimRange(edge, targetMs, boundedInitial, durationMs);

          expect(next.startMs).toBeGreaterThanOrEqual(0);
          expect(next.endMs).toBeLessThanOrEqual(durationMs);
          expect(next.endMs - next.startMs).toBeGreaterThanOrEqual(TRIM_MIN_GAP_MS);
        },
      ),
    );
  });
});
