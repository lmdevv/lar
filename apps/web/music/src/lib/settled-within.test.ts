import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { settledWithin } from "./settled-within";

/** Whether `promise` has resolved after the timers and microtasks due so far ran. */
const resolvedYet = async (promise: Promise<void>): Promise<boolean> => {
  const state = { done: false };

  void (async () => {
    await promise;
    state.done = true;
  })();

  await vi.advanceTimersByTimeAsync(0);

  return state.done;
};

describe("settledWithin", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("resolves as soon as the work answers", async () => {
    const work = Promise.withResolvers<string>();
    const waited = settledWithin(1500, work.promise);

    expect(await resolvedYet(waited)).toBe(false);

    work.resolve("answered");

    expect(await resolvedYet(waited)).toBe(true);
  });

  it("resolves, never rejects, when the work fails", async () => {
    const waited = settledWithin(1500, Promise.reject(new Error("refused")));

    await expect(waited).resolves.toBeUndefined();
  });

  it("stops waiting for slow work at the limit", async () => {
    const waited = settledWithin(1500, new Promise(() => undefined));

    await vi.advanceTimersByTimeAsync(1499);

    expect(await resolvedYet(waited)).toBe(false);

    await vi.advanceTimersByTimeAsync(1);

    expect(await resolvedYet(waited)).toBe(true);
  });
});
