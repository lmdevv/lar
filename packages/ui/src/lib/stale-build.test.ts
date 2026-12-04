import { describe, expect, it } from "vitest";

import { reloadOnStaleChunk } from "./stale-build";

/** Lets every pending promise callback run, as the browser does before its next task. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * One browser tab. Each load is a fresh page on a fresh window, as `location.reload()` gives, and
 * the tab's session storage outlives it, unless the browser blocks storage. The server answers
 * the page's address unless the test stops it.
 */
const tab = (storage: "kept" | "blocked" = "kept") => {
  const kept = new Map<string, string>();
  let now = Date.UTC(2026, 11, 4, 12);
  const reloadedAt: number[] = [];
  let playing = false;
  let serverUp = true;
  let timers: { readonly at: number; readonly fire: () => void }[] = [];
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
        reloadedAt.push(now);
        load();
      },
      now: () => now,
      playing: () => playing,
      serverAnswers: async () => serverUp,
      sleep: async (ms) => {
        await new Promise<void>((resolve) => {
          timers.push({ at: now + ms, fire: resolve });
        });
      },
    });
  };

  load();

  return {
    /** Fails a script the way Vite reports it, and says whether the app still sees the error. */
    failChunk: async () => {
      const event = new Event("vite:preloadError", { cancelable: true });

      window.dispatchEvent(event);
      await settle();

      return { appSeesError: !event.defaultPrevented };
    },
    /** Moves the clock on, firing each timer as its time comes. */
    wait: async (ms: number) => {
      const fireUntil = async (end: number): Promise<void> => {
        const next = timers.reduce<(typeof timers)[number] | undefined>(
          (soonest, timer) =>
            timer.at <= end && (soonest === undefined || timer.at < soonest.at) ? timer : soonest,
          undefined,
        );

        if (next === undefined) {
          now = end;

          return;
        }

        timers = timers.filter((timer) => timer !== next);
        now = next.at;
        next.fire();
        await settle();

        return fireUntil(end);
      };

      await fireUntil(now + ms);
    },
    play: (on: boolean) => {
      playing = on;
    },
    server: (up: boolean) => {
      serverUp = up;
    },
    /** When, after the tab opened, each reload happened. */
    reloads: () => reloadedAt.map((at) => at - Date.UTC(2026, 11, 4, 12)),
  };
};

describe("reloadOnStaleChunk", () => {
  it("reloads the tab once and keeps the error from the app", async () => {
    const page = tab();

    expect(await page.failChunk()).toEqual({ appSeesError: false });
    expect(page.reloads()).toEqual([0]);
  });

  it("waits for a stopped server to answer, then reloads once", async () => {
    const page = tab();

    page.server(false);

    expect(await page.failChunk()).toEqual({ appSeesError: false });
    expect(await page.failChunk()).toEqual({ appSeesError: false });

    await page.wait(20_000);

    expect(page.reloads()).toEqual([]);

    page.server(true);
    await page.wait(2_000);

    expect(page.reloads()).toEqual([22_000]);
  });

  it("stops waiting after 5 minutes without an answer and leaves the page", async () => {
    const page = tab();

    page.server(false);
    await page.failChunk();
    await page.wait(5 * 60_000);
    page.server(true);
    await page.wait(60_000);

    expect(page.reloads()).toEqual([]);
  });

  it("waits again on the next failure after giving up", async () => {
    const page = tab();

    page.server(false);
    await page.failChunk();
    await page.wait(5 * 60_000);
    page.server(true);

    expect(await page.failChunk()).toEqual({ appSeesError: false });
    expect(page.reloads()).toEqual([5 * 60_000]);
  });

  it("lets the error through in the reloaded page within 30 seconds", async () => {
    const page = tab();

    await page.failChunk();
    await page.wait(29_999);

    expect(await page.failChunk()).toEqual({ appSeesError: true });
    expect(page.reloads()).toEqual([0]);
  });

  it("counts the 30 seconds from the reload, not from the failure", async () => {
    const page = tab();

    page.server(false);
    await page.failChunk();
    await page.wait(40_000);
    page.server(true);
    await page.wait(2_000);
    await page.wait(29_999);

    expect(await page.failChunk()).toEqual({ appSeesError: true });
    expect(page.reloads()).toEqual([42_000]);
  });

  it("reloads again once 30 seconds have passed", async () => {
    const page = tab();

    await page.failChunk();
    await page.wait(30_000);

    expect(await page.failChunk()).toEqual({ appSeesError: false });
    expect(page.reloads()).toEqual([0, 30_000]);
  });

  it("leaves a playing tab alone, then reloads once playback stops", async () => {
    const page = tab();

    page.play(true);

    expect(await page.failChunk()).toEqual({ appSeesError: true });
    expect(page.reloads()).toEqual([]);

    page.play(false);

    expect(await page.failChunk()).toEqual({ appSeesError: false });
    expect(page.reloads()).toEqual([0]);
  });

  it("doesn't reload a tab that starts playing while it waits", async () => {
    const page = tab();

    page.server(false);
    await page.failChunk();
    page.play(true);
    page.server(true);
    await page.wait(2_000);

    expect(page.reloads()).toEqual([]);
  });

  it("never reloads without session storage", async () => {
    const page = tab("blocked");

    expect(await page.failChunk()).toEqual({ appSeesError: true });
    expect(await page.failChunk()).toEqual({ appSeesError: true });
    expect(page.reloads()).toEqual([]);
  });
});
