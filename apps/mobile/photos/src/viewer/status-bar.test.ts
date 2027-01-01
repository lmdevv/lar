import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { LATE_TAP_MS, makeTopTaps } from "./status-bar";

beforeEach(() => void vi.useFakeTimers());

afterEach(() => void vi.useRealTimers());

it("lets the grid go to its top while nothing was ever over it", () => {
  const taps = makeTopTaps();

  taps.cover(false);
  expect(taps.areHeard()).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps the grid where it is while a photo is open, and a moment after", () => {
  const taps = makeTopTaps();
  const told: Array<boolean> = [];

  taps.subscribe(() => told.push(taps.areHeard()));
  taps.cover(true);
  expect(taps.areHeard()).toBe(false);

  taps.cover(false);
  vi.advanceTimersByTime(LATE_TAP_MS - 1);
  expect(taps.areHeard()).toBe(false);

  vi.advanceTimersByTime(1);
  expect(taps.areHeard()).toBe(true);
  expect(told).toEqual([false, true]);
});

it("still keeps it when another photo opens in that moment", () => {
  const taps = makeTopTaps();

  taps.cover(true);
  taps.cover(false);
  vi.advanceTimersByTime(LATE_TAP_MS / 2);
  taps.cover(true);
  vi.advanceTimersByTime(10 * LATE_TAP_MS);
  expect(taps.areHeard()).toBe(false);
});

it("tells nobody who stopped listening", () => {
  const taps = makeTopTaps();
  const told = vi.fn<() => void>();

  taps.subscribe(told)();
  taps.cover(true);
  expect(told).not.toHaveBeenCalled();
});

it("keeps the grid where it is for a moment after the app's own view in the bar is pressed", () => {
  const taps = makeTopTaps();

  taps.pause();
  vi.advanceTimersByTime(LATE_TAP_MS / 2);
  taps.pause();
  vi.advanceTimersByTime(LATE_TAP_MS - 1);
  expect(taps.areHeard()).toBe(false);

  vi.advanceTimersByTime(1);
  expect(taps.areHeard()).toBe(true);
});

it("keeps it under a photo that opens or is open as that view is pressed", () => {
  const taps = makeTopTaps();

  taps.pause();
  taps.cover(true);
  taps.pause();
  vi.advanceTimersByTime(LATE_TAP_MS * 2);
  expect(taps.areHeard()).toBe(false);

  taps.cover(false);
  vi.advanceTimersByTime(LATE_TAP_MS);
  expect(taps.areHeard()).toBe(true);
});
