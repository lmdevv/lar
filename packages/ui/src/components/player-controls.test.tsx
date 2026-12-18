import { fixedValue } from "@lar-media/ui/lib/live-value";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { KeyHintProvider } from "./key-hint";
import { PlayerButton, PlayerControls } from "./player-controls";
import type { PlayerControlHotkeys } from "./player-controls";
import { TrackPopover } from "./track-popover";

const noop = (): void => undefined;

const HOTKEYS: PlayerControlHotkeys = {
  playPause: { hotkey: "Space", alternatives: ["K"] },
  back: "J",
  forward: "L",
  mute: "M",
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
          onFullscreen={noop}
        />
      </KeyHintProvider>,
    );

    expect(html).toMatch(/aria-label="Pause"[^>]*aria-keyshortcuts="Space K"/u);
    expect(html).toMatch(/aria-label="Back 10 seconds"[^>]*aria-keyshortcuts="J"/u);
    expect(html).toMatch(/aria-label="Forward 10 seconds"[^>]*aria-keyshortcuts="L"/u);
    expect(html).toMatch(/aria-label="Mute"[^>]*aria-keyshortcuts="M"/u);
    expect(html).toMatch(/aria-label="Audio, subtitles, and quality"[^>]*aria-keyshortcuts="C"/u);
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
