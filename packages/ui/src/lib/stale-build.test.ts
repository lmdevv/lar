import { describe, expect, it } from "vitest";

import { reloadOnStaleChunk } from "./stale-build";

/**
 * One browser tab. Each load is a fresh page on a fresh window, as `location.reload()` gives, and
 * the tab's session storage outlives it, unless the browser blocks storage.
 */
const tab = (storage: "kept" | "blocked" = "kept") => {
  const kept = new Map<string, string>();
  let now = Date.UTC(2026, 11, 4, 12);
  let reloads = 0;
  let playing = false;
  let window = new EventTarget();

  const load = () => {
    window = new EventTarget();
    reloadOnStaleChunk({
      events: window,
      storage: () => {
        if (storage === "blocked") {
          throw new DOMException("The operation is insecure.", "SecurityError");
        }

        return {
          getItem: (key) => kept.get(key) ?? null,
          setItem: (key, value) => {
            kept.set(key, value);
          },
        };
      },
      reload: () => {
        reloads += 1;
        load();
      },
      now: () => now,
      playing: () => playing,
    });
  };

  load();

  return {
    /** Fails a script the way Vite reports it, and says whether the app still sees the error. */
    failChunk: () => {
      const event = new Event("vite:preloadError", { cancelable: true });

      window.dispatchEvent(event);

      return { appSeesError: !event.defaultPrevented };
    },
    wait: (ms: number) => {
      now += ms;
    },
    play: (on: boolean) => {
      playing = on;
    },
    reloads: () => reloads,
  };
};

describe("reloadOnStaleChunk", () => {
  it("reloads the tab once and keeps the error from the app", () => {
    const page = tab();

    expect(page.failChunk()).toEqual({ appSeesError: false });
    expect(page.reloads()).toBe(1);
  });

  it("lets the error through in the reloaded page within 30 seconds", () => {
    const page = tab();

    page.failChunk();
    page.wait(29_999);

    expect(page.failChunk()).toEqual({ appSeesError: true });
    expect(page.reloads()).toBe(1);
  });

  it("reloads again once 30 seconds have passed", () => {
    const page = tab();

    page.failChunk();
    page.wait(30_000);

    expect(page.failChunk()).toEqual({ appSeesError: false });
    expect(page.reloads()).toBe(2);
  });

  it("leaves a playing tab alone, then reloads once playback stops", () => {
    const page = tab();

    page.play(true);

    expect(page.failChunk()).toEqual({ appSeesError: true });
    expect(page.reloads()).toBe(0);

    page.play(false);

    expect(page.failChunk()).toEqual({ appSeesError: false });
    expect(page.reloads()).toBe(1);
  });

  it("never reloads without session storage", () => {
    const page = tab("blocked");

    expect(page.failChunk()).toEqual({ appSeesError: true });
    expect(page.failChunk()).toEqual({ appSeesError: true });
    expect(page.reloads()).toBe(0);
  });
});
