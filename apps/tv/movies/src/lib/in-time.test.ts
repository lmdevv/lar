import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { inTime } from "./in-time";

describe("inTime", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("passes on what loads in time and leaves no timer behind", async () => {
    await expect(inTime(Promise.resolve("Sintel"), 2_000)).resolves.toBe("Sintel");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up on a request that fails", async () => {
    await expect(inTime(Promise.reject(new Error("offline")), 2_000)).resolves.toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up on a request that never answers", async () => {
    const waiting = inTime(new Promise<string>(() => undefined), 2_000);

    await vi.advanceTimersByTimeAsync(2_000);
    await expect(waiting).resolves.toBeNull();
  });
});
