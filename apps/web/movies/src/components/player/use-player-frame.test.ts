import { describe, expect, it } from "vitest";

import { observeNativeVideoFullscreen } from "./use-player-frame";
import type { NativeFullscreenHost } from "./use-player-frame";

class FakeFullscreenVideo extends EventTarget implements NativeFullscreenHost {
  webkitDisplayingFullscreen?: boolean;
  webkitPresentationMode?: string;
}

describe("observeNativeVideoFullscreen", () => {
  it("tracks webkitbeginfullscreen and clears on webkitendfullscreen even if webkitDisplayingFullscreen lags", () => {
    const video = new FakeFullscreenVideo();
    video.webkitDisplayingFullscreen = false;

    const states: Array<boolean> = [];
    const stop = observeNativeVideoFullscreen(video, (active) => states.push(active));

    expect(states).toEqual([false]);

    video.webkitDisplayingFullscreen = true;
    video.dispatchEvent(new Event("webkitbeginfullscreen"));
    expect(states).toEqual([false, true]);

    // iOS Safari can still report webkitDisplayingFullscreen === true when exit begins.
    video.dispatchEvent(new Event("webkitendfullscreen"));
    expect(states).toEqual([false, true, false]);

    stop();
    video.dispatchEvent(new Event("webkitbeginfullscreen"));
    expect(states).toEqual([false, true, false]);
  });

  it("tracks Safari PiP to fullscreen and fullscreen to inline via webkitpresentationmodechanged", () => {
    const video = new FakeFullscreenVideo();
    video.webkitPresentationMode = "picture-in-picture";
    video.webkitDisplayingFullscreen = false;

    const states: Array<boolean> = [];
    const stop = observeNativeVideoFullscreen(video, (active) => states.push(active));

    expect(states).toEqual([false]);

    video.webkitPresentationMode = "fullscreen";
    video.webkitDisplayingFullscreen = true;
    video.dispatchEvent(new Event("webkitpresentationmodechanged"));
    expect(states).toEqual([false, true]);

    // Transition back to inline clears fullscreen even if webkitDisplayingFullscreen lags.
    video.webkitPresentationMode = "inline";
    video.dispatchEvent(new Event("webkitpresentationmodechanged"));
    expect(states).toEqual([false, true, false]);

    video.webkitPresentationMode = "picture-in-picture";
    video.dispatchEvent(new Event("webkitpresentationmodechanged"));
    expect(states).toEqual([false, true, false, false]);

    stop();
  });
});
