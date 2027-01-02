import { fixedValue } from "@lar-media/ui/lib/live-value";
import * as fc from "fast-check";
import type { RefObject } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { KeyHint, KeyHintProvider } from "./key-hint";
import { PlayerButton, PlayerControls, Scrubber } from "./player-controls";
import type { PlayerControlHotkeys, ScrubberTrim } from "./player-controls";
import { TRIM_MIN_GAP_MS, buildTrimHandleProps, clampTrimRange } from "./scrubber-trim";
import type { TrimDragState, TrimEdge, TrimRange } from "./scrubber-trim";
import { SubtitleDelay } from "./subtitle-delay";
import { TrackPanel, TrackPopover, TrackSheetPanel } from "./track-popover";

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

const trackRefAt = (
  left: number,
  width: number,
): RefObject<Pick<HTMLElement, "getBoundingClientRect"> | null> => ({
  current: {
    getBoundingClientRect: () => ({
      x: left,
      y: 0,
      left,
      top: 0,
      right: left + width,
      bottom: 0,
      width,
      height: 0,
      toJSON: () => ({}),
    }),
  },
});

const makeKey = (key: string, shiftKey = false) => ({
  key,
  shiftKey,
  preventDefault: vi.fn(),
  stopPropagation: vi.fn(),
});

const makePointer = (clientX: number, pointerId = 1, capture = { held: false }) => {
  const setPointerCapture = vi.fn(() => {
    capture.held = true;
  });

  const releasePointerCapture = vi.fn(() => {
    capture.held = false;
  });

  return {
    clientX,
    pointerId,
    button: 0,
    pointerType: "mouse" as const,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    currentTarget: {
      focus: vi.fn(),
      setPointerCapture,
      releasePointerCapture,
      hasPointerCapture: () => capture.held,
    },
  };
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

describe("KeyHint", () => {
  it("omits aria-keyshortcuts when hotkey is undefined", () => {
    const html = renderToStaticMarkup(
      <KeyHint label="Find subtitles">
        <button type="button" aria-label="Find subtitles" />
      </KeyHint>,
    );

    expect(html).toContain('aria-label="Find subtitles"');
    expect(html).not.toContain("aria-keyshortcuts");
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

describe("TrackPanel", () => {
  const choices = [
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
  ];

  it("marks column headings with data-slot and renders a footer only when provided", () => {
    const withFooter = renderToStaticMarkup(
      <TrackPanel choices={choices} footer={<span>Subtitle tools</span>} />,
    );

    expect(withFooter).toContain('data-slot="track-column-heading"');
    expect(withFooter).toContain('data-slot="track-panel-footer"');
    expect(withFooter).toContain("Subtitle tools");

    const withoutFooter = renderToStaticMarkup(<TrackPanel choices={choices} />);

    expect(withoutFooter).not.toContain('data-slot="track-panel-footer"');
  });

  it("renders Header Underline tabs on TrackSheetPanel and scopes footer to footerTab", () => {
    const html = renderToStaticMarkup(
      <TrackSheetPanel
        label="Audio, subtitles, and quality"
        choices={choices}
        activeTabId="subtitles"
        onSelectTab={noop}
        footerTab="subtitles"
        footer={<span>Subtitle actions</span>}
      />,
    );

    expect(html).toContain('role="tablist"');
    expect(html).toContain('role="tab"');
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain('aria-controls="');
    expect(html).toContain('role="tabpanel"');
    expect(html).toContain('aria-labelledby="');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('tabindex="-1"');
    expect(html).toContain('aria-label="Subtitles"');
    expect(html).toContain("Subtitle actions");

    const audioTabHtml = renderToStaticMarkup(
      <TrackSheetPanel
        label="Audio, subtitles, and quality"
        choices={choices}
        activeTabId="audio"
        onSelectTab={noop}
        footerTab="subtitles"
        footer={<span>Subtitle actions</span>}
      />,
    );

    expect(audioTabHtml).toContain('aria-label="Audio"');
    expect(audioTabHtml).not.toContain("Subtitle actions");
  });
});

describe("SubtitleDelay", () => {
  it("renders Earlier and Later shortcut attributes, icon-only Reset, and unavailable copy", () => {
    const html = renderToStaticMarkup(
      <SubtitleDelay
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
    expect(html).toMatch(/aria-label="Earlier"[^>]*aria-keyshortcuts="G"/u);
    expect(html).toMatch(/aria-label="Later"[^>]*aria-keyshortcuts="H"/u);
    expect(html).toContain('aria-label="Reset"');
    expect(html).not.toContain(">Reset</button>");
    expect(html).toContain("Subtitles are off");
  });

  it("omits aria-keyshortcuts when hotkeys are undefined", () => {
    const html = renderToStaticMarkup(
      <SubtitleDelay
        value="+0.5"
        resettable
        onEarlier={noop}
        onLater={noop}
        onReset={noop}
        onEntry={noop}
      />,
    );

    expect(html).not.toContain("aria-keyshortcuts");
    expect(html).toContain('value="+0.5"');
  });

  it("visually hides the unavailable copy when hideReason is set while keeping aria-describedby", () => {
    const html = renderToStaticMarkup(
      <SubtitleDelay
        value="0.0"
        unavailable="Burned into the video. Appearance and delay are fixed."
        hideReason
        resettable={false}
        onEarlier={noop}
        onLater={noop}
        onReset={noop}
        onEntry={noop}
      />,
    );

    expect(html).toContain("aria-describedby=");
    expect(html).toContain("sr-only");
    expect(html).toContain("Burned into the video. Appearance and delay are fixed.");
  });
});

describe("Scrubber trim", () => {
  it("renders trim range and Segment start/end slider handles with ARIA values", () => {
    const html = renderToStaticMarkup(
      <Scrubber
        position={20}
        duration={120}
        onSeek={noop}
        segments={[{ startMs: 5_000, endMs: 20_000, kind: "intro" }]}
        trim={{ startMs: 10_000, endMs: 40_000, kind: "intro", onChange: noop }}
      />,
    );

    expect(html).toContain('data-slot="scrubber-segment"');
    expect(html).toContain('data-slot="scrubber-trim-range"');
    expect(html).toContain('data-kind="intro"');
    expect(html).toContain('aria-label="Segment start"');
    expect(html).toContain('aria-label="Segment end"');
    expect(html).toContain('aria-valuenow="10"');
    expect(html).toContain('aria-valuenow="40"');
    expect(html).toContain('aria-valuetext="0:10"');
    expect(html).toContain('aria-valuetext="0:40"');
  });

  it("nudges and commits on ArrowLeft/Right/Page/Home/End and swallows ArrowUp/Down", () => {
    const changes: TrimRange[] = [];
    const commits: Array<{ readonly range: TrimRange; readonly edge: TrimEdge }> = [];

    const trim: ScrubberTrim = {
      startMs: 10_000,
      endMs: 40_000,
      kind: "intro",
      onChange: (range) => changes.push(range),
      onCommit: (range, edge) => commits.push({ range, edge }),
    };

    const trackRef: RefObject<Pick<HTMLElement, "getBoundingClientRect"> | null> = {
      current: null,
    };

    const dragRef: RefObject<TrimDragState | null> = { current: null };

    const startProps = buildTrimHandleProps({
      edge: "start",
      trim,
      duration: 120,
      trackRef,
      dragRef,
    });

    const endProps = buildTrimHandleProps({ edge: "end", trim, duration: 120, trackRef, dragRef });

    for (const key of ["ArrowUp", "ArrowDown"]) {
      const event = makeKey(key);

      startProps.onKeyDown(event);
      expect(event.preventDefault).toHaveBeenCalledTimes(1);
      expect(event.stopPropagation).toHaveBeenCalledTimes(1);
    }

    expect(changes).toEqual([]);
    expect(commits).toEqual([]);

    const right = makeKey("ArrowRight");

    startProps.onKeyDown(right);
    expect(right.preventDefault).toHaveBeenCalledTimes(1);
    expect(right.stopPropagation).toHaveBeenCalledTimes(1);

    startProps.onKeyDown(makeKey("ArrowLeft", true));
    startProps.onKeyDown(makeKey("Home"));
    endProps.onKeyDown(makeKey("PageUp"));
    endProps.onKeyDown(makeKey("PageDown"));
    endProps.onKeyDown(makeKey("End"));

    expect(changes).toEqual([
      { startMs: 10_500, endMs: 40_000 },
      { startMs: 9_900, endMs: 40_000 },
      { startMs: 0, endMs: 40_000 },
      { startMs: 10_000, endMs: 45_000 },
      { startMs: 10_000, endMs: 35_000 },
      { startMs: 10_000, endMs: 120_000 },
    ]);
    expect(commits).toEqual([
      { range: { startMs: 10_500, endMs: 40_000 }, edge: "start" },
      { range: { startMs: 9_900, endMs: 40_000 }, edge: "start" },
      { range: { startMs: 0, endMs: 40_000 }, edge: "start" },
      { range: { startMs: 10_000, endMs: 45_000 }, edge: "end" },
      { range: { startMs: 10_000, endMs: 35_000 }, edge: "end" },
      { range: { startMs: 10_000, endMs: 120_000 }, edge: "end" },
    ]);
  });

  it("drags by delta from an off-center grab without jumping and commits only on pointer up", () => {
    const changes: TrimRange[] = [];
    const commits: Array<{ readonly range: TrimRange; readonly edge: TrimEdge }> = [];
    const onDragStart = vi.fn();

    const trim: ScrubberTrim = {
      startMs: 10_000,
      endMs: 40_000,
      kind: "intro",
      onChange: (range) => changes.push(range),
      onCommit: (range, edge) => commits.push({ range, edge }),
    };

    const trackRef = trackRefAt(100, 200);
    const dragRef: RefObject<TrimDragState | null> = { current: null };

    const startProps = buildTrimHandleProps({
      edge: "start",
      trim,
      duration: 100,
      trackRef,
      dragRef,
      onDragStart,
    });

    const capture = { held: false };

    // Handle center is at x = 120 (10% of 200px); grab 5px off-center at x = 125.
    const down = makePointer(125, 7, capture);

    startProps.onPointerDown(down);
    expect(onDragStart).toHaveBeenCalledTimes(1);
    expect(down.currentTarget.setPointerCapture).toHaveBeenCalledWith(7);

    // Zero movement at the off-center grab point must not jump.
    startProps.onPointerMove(makePointer(125, 7, capture));
    expect(changes).toEqual([]);

    // Move +30px (+15_000ms) -> 25_000ms, then past end -> clamped to 40_000 - 2_001 = 37_999ms.
    startProps.onPointerMove(makePointer(155, 7, capture));
    startProps.onPointerMove(makePointer(255, 7, capture));

    const up = makePointer(255, 7, capture);

    startProps.onPointerUp(up);
    // Subsequent lostpointercapture after pointerup must not restore initial.
    startProps.onLostPointerCapture(makePointer(255, 7, capture));

    expect(up.currentTarget.releasePointerCapture).toHaveBeenCalledWith(7);
    expect(changes).toEqual([
      { startMs: 25_000, endMs: 40_000 },
      { startMs: 40_000 - TRIM_MIN_GAP_MS, endMs: 40_000 },
    ]);
    expect(commits).toEqual([
      { range: { startMs: 40_000 - TRIM_MIN_GAP_MS, endMs: 40_000 }, edge: "start" },
    ]);
  });

  it("ignores a second pointer while a drag is active", () => {
    const changes: TrimRange[] = [];
    const onDragStart = vi.fn();

    const trim: ScrubberTrim = {
      startMs: 10_000,
      endMs: 40_000,
      kind: "intro",
      onChange: (range) => changes.push(range),
    };

    const trackRef = trackRefAt(100, 200);
    const dragRef: RefObject<TrimDragState | null> = { current: null };

    const startProps = buildTrimHandleProps({
      edge: "start",
      trim,
      duration: 100,
      trackRef,
      dragRef,
      onDragStart,
    });

    const endProps = buildTrimHandleProps({
      edge: "end",
      trim,
      duration: 100,
      trackRef,
      dragRef,
      onDragStart,
    });

    const firstCapture = { held: false };

    startProps.onPointerDown(makePointer(120, 1, firstCapture));

    const secondDown = makePointer(180, 2, { held: false });

    endProps.onPointerDown(secondDown);
    expect(secondDown.stopPropagation).toHaveBeenCalledTimes(1);
    expect(secondDown.currentTarget.setPointerCapture).not.toHaveBeenCalled();
    expect(onDragStart).toHaveBeenCalledTimes(1);

    endProps.onPointerMove(makePointer(190, 2));
    endProps.onPointerUp(makePointer(190, 2));
    expect(changes).toEqual([]);
    expect(dragRef.current?.pointerId).toBe(1);
  });

  it("restores the initial range and skips onCommit on pointer cancel or lost capture", () => {
    const changes: TrimRange[] = [];
    const commits: TrimRange[] = [];

    const trim: ScrubberTrim = {
      startMs: 10_000,
      endMs: 40_000,
      kind: "intro",
      onChange: (range) => changes.push(range),
      onCommit: (range) => commits.push(range),
    };

    const trackRef = trackRefAt(100, 200);
    const dragRef: RefObject<TrimDragState | null> = { current: null };

    const startProps = buildTrimHandleProps({
      edge: "start",
      trim,
      duration: 100,
      trackRef,
      dragRef,
    });

    const capture = { held: false };

    startProps.onPointerDown(makePointer(120, 3, capture));
    startProps.onPointerMove(makePointer(150, 3, capture));

    const cancel = makePointer(150, 3, capture);

    startProps.onPointerCancel(cancel);
    expect(cancel.currentTarget.releasePointerCapture).toHaveBeenCalledWith(3);
    expect(dragRef.current).toBeNull();
    expect(changes).toEqual([
      { startMs: 25_000, endMs: 40_000 },
      { startMs: 10_000, endMs: 40_000 },
    ]);
    expect(commits).toEqual([]);

    // Unexpected lostpointercapture mid-drag also cancels and restores initial.
    const lostCapture = { held: false };

    startProps.onPointerDown(makePointer(120, 4, lostCapture));
    startProps.onPointerMove(makePointer(140, 4, lostCapture));
    startProps.onLostPointerCapture(makePointer(140, 4, lostCapture));
    expect(dragRef.current).toBeNull();
    expect(changes.at(-1)).toEqual({ startMs: 10_000, endMs: 40_000 });
    expect(commits).toEqual([]);

    // When onCancel is provided, cancellation delegates full state restore instead of calling onChange.
    const started = vi.fn();
    const cancelled: Array<TrimRange> = [];
    const customChanges: Array<TrimRange> = [];

    const endProps = buildTrimHandleProps({
      edge: "end",
      trim: {
        startMs: 80_000,
        endMs: 100_000,
        kind: "credits",
        onDragStart: started,
        onChange: (range) => customChanges.push(range),
        onCancel: (initial) => cancelled.push(initial),
      },
      duration: 100,
      trackRef,
      dragRef,
    });

    const cancelCapture = { held: false };

    endProps.onPointerDown(makePointer(300, 5, cancelCapture));
    endProps.onPointerMove(makePointer(280, 5, cancelCapture));
    endProps.onPointerCancel(makePointer(280, 5, cancelCapture));
    expect(started).toHaveBeenCalledTimes(1);
    expect(customChanges).toEqual([{ startMs: 80_000, endMs: 90_000 }]);
    expect(cancelled).toEqual([{ startMs: 80_000, endMs: 100_000 }]);
  });

  it("keeps trimmed ranges within bounds and separated by at least default or custom minMs", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 600_000 }),
        fc.constantFrom("start" as const, "end" as const),
        fc.integer({ min: -50_000, max: 650_000 }),
        fc.option(fc.integer({ min: 0, max: 10_000 }), { nil: undefined }),
        (durationMs, edge, targetMs, customMinMs) => {
          const minGap = Math.min(customMinMs ?? TRIM_MIN_GAP_MS, durationMs);
          const start = Math.floor(durationMs * 0.25);
          const end = Math.min(durationMs, Math.max(start + minGap, Math.floor(durationMs * 0.75)));

          const initial: TrimRange =
            end - start < minGap
              ? { startMs: 0, endMs: durationMs }
              : { startMs: start, endMs: end };

          const next = clampTrimRange(edge, targetMs, initial, durationMs, customMinMs);

          expect(next.startMs).toBeGreaterThanOrEqual(0);
          expect(next.endMs).toBeLessThanOrEqual(durationMs);
          expect(next.endMs - next.startMs).toBeGreaterThanOrEqual(minGap);
        },
      ),
    );
  });
});
