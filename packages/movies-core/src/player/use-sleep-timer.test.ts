import { SLEEP_FADE_MS, SleepTimer } from "@lar-media/contracts/sleep-timer";
import type { SleepReading } from "@lar-media/contracts/sleep-timer";
import { EpochMillis } from "@lar-media/contracts/units";
import { describe, expect, it } from "vitest";

import {
  cancelSleepView,
  initialSleepView,
  reportSleepView,
  setSleepView,
  tickSleepView,
} from "./use-sleep-timer";

const NOW = 1_760_000_000_000;

const MINUTE = 60_000;

const at = (ms: number): EpochMillis => EpochMillis.make(NOW + ms);

const reading = (overrides: Partial<SleepReading> = {}): SleepReading => ({
  itemKey: "show:ep1",
  leftMs: 20 * MINUTE,
  playing: true,
  ...overrides,
});

describe("useSleepTimer choice state", () => {
  it("starts null and records a timed choice until it finishes sleeping", () => {
    const start = initialSleepView(at(0));

    expect(start.choice).toBeNull();

    const choice = { kind: "after", minutes: 15 } as const;
    const counting = setSleepView(choice, reading(), at(0));

    expect(counting.choice).toStrictEqual(choice);
    expect(SleepTimer.$is("Counting")(counting.timer)).toBe(true);

    // Keeps the choice through ticks while counting and while fading out.
    const midpoint = tickSleepView(counting, reading(), at(7 * MINUTE));

    expect(midpoint.choice).toStrictEqual(choice);

    const fading = tickSleepView(midpoint, reading(), at(15 * MINUTE));

    expect(SleepTimer.$is("Fading")(fading.timer)).toBe(true);
    expect(fading.choice).toStrictEqual(choice);

    // Clears once the timer finishes fading and enters Slept.
    const slept = tickSleepView(fading, reading(), at(15 * MINUTE + SLEEP_FADE_MS));

    expect(SleepTimer.$is("Slept")(slept.timer)).toBe(true);
    expect(slept.choice).toBeNull();
  });

  it("tracks an episode-end choice and clears it when another episode plays or it ends", () => {
    const choice = { kind: "itemEnd", itemKey: "show:ep1" } as const;
    const active = setSleepView(choice, reading(), at(0));

    expect(active.choice).toStrictEqual(choice);

    // Same episode with plenty of time left does not change the view.
    expect(reportSleepView(active, reading({ leftMs: 10 * MINUTE }), at(MINUTE))).toBe(active);

    // Within the fade window keeps the choice while fading, then clears at sleep.
    const fading = reportSleepView(active, reading({ leftMs: 4_000 }), at(2 * MINUTE));

    expect(SleepTimer.$is("Fading")(fading.timer)).toBe(true);
    expect(fading.choice).toStrictEqual(choice);

    const slept = tickSleepView(fading, reading({ leftMs: 0 }), at(2 * MINUTE + 4_000));

    expect(SleepTimer.$is("Slept")(slept.timer)).toBe(true);
    expect(slept.choice).toBeNull();

    // Moving to another episode cancels the item-end timer and clears choice.
    const moved = reportSleepView(active, reading({ itemKey: "show:ep2" }), at(MINUTE));

    expect(SleepTimer.$is("Off")(moved.timer)).toBe(true);
    expect(moved.choice).toBeNull();
  });

  it("replaces choice when changed and clears it on cancel", () => {
    const first = setSleepView({ kind: "after", minutes: 30 }, reading(), at(0));
    const second = setSleepView({ kind: "itemEnd", itemKey: "show:ep1" }, reading(), at(MINUTE));

    expect(second.choice).toStrictEqual({ kind: "itemEnd", itemKey: "show:ep1" });

    const cancelled = cancelSleepView(first);

    expect(SleepTimer.$is("Off")(cancelled.timer)).toBe(true);
    expect(cancelled.choice).toBeNull();
    expect(cancelSleepView(cancelled)).toBe(cancelled);
  });
});
