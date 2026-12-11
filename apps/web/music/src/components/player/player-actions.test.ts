import type { Device } from "@lar-media/player/connect-devices";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { moveDone, steppedVolume, thisBrowserKind } from "./player-actions";
import type { PendingMove } from "./player-actions";

describe("thisBrowserKind", () => {
  it("counts an iPhone or an Android phone as a phone, and a computer or tablet as a browser", () => {
    expect(thisBrowserKind("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)")).toBe("phone");
    expect(thisBrowserKind("Mozilla/5.0 (Linux; Android 15) Mobile Safari/537.36")).toBe("phone");
    expect(thisBrowserKind("Mozilla/5.0 (Linux; Android 15) Safari/537.36")).toBe("web");
    expect(thisBrowserKind("Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0")).toBe("web");
  });
});

const toDesk: PendingMove = {
  id: 1,
  target: { device: "desk" },
  name: "Chrome on Linux",
  landed: true,
};

const desk = (pending: boolean): Device => ({
  id: "desk",
  name: "Chrome on Linux",
  output: { kind: "local" },
  playback: { trackId: "a", playing: true, positionMs: 30_000, at: 1000, pending },
});

describe("moveDone", () => {
  it("keeps waiting once this browser stopped while the device has not loaded the song", () => {
    expect(moveDone(toDesk, { here: false, devices: [desk(true)] })).toBe(false);
  });

  it("is done once the device reports the song itself", () => {
    expect(moveDone(toDesk, { here: false, devices: [desk(false)] })).toBe(true);
  });

  it("takes no report made before the core took the move", () => {
    expect(moveDone({ ...toDesk, landed: false }, { here: false, devices: [desk(false)] })).toBe(
      false,
    );
  });

  it("is done moving here once this browser holds the song", () => {
    const here: PendingMove = { id: 2, target: "here", name: "this browser", landed: true };

    expect(moveDone(here, { here: false, devices: [desk(false)] })).toBe(false);
    expect(moveDone(here, { here: true, devices: [] })).toBe(true);
  });
});

describe("steppedVolume", () => {
  it("moves the volume a twentieth up or down", () => {
    expect(steppedVolume(0.5, 1)).toBe(0.55);
    expect(steppedVolume(0.5, -1)).toBe(0.45);
    expect(steppedVolume(0.7, 1)).toBe(0.75);
  });

  it("stops at silence and full volume", () => {
    expect(steppedVolume(1, 1)).toBe(1);
    expect(steppedVolume(0.98, 1)).toBe(1);
    expect(steppedVolume(0, -1)).toBe(0);
    expect(steppedVolume(0.02, -1)).toBe(0);
  });

  it("stays within 0 to 1 on the slider's hundredths, and a step up undoes a step down", () => {
    const volume = fc.integer({ min: 0, max: 100 }).map((hundredths) => hundredths / 100);

    fc.assert(
      fc.property(volume, fc.constantFrom(1 as const, -1 as const), (start, direction) => {
        const next = steppedVolume(start, direction);

        expect(next).toBeGreaterThanOrEqual(0);
        expect(next).toBeLessThanOrEqual(1);
        expect(Math.round(next * 100) / 100).toBe(next);

        if (start >= 0.05 && start <= 0.95) {
          expect(steppedVolume(next, direction === 1 ? -1 : 1)).toBe(start);
        }
      }),
    );
  });
});
