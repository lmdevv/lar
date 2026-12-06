import { describe, expect, it } from "vitest";

import { ANSWERING, observe, reachOf } from "./server-reach";
import type { Observation, Reachability } from "./server-reach";

const connected = { offlinePhase: false, socketLost: false, stalled: false };

describe("reachOf", () => {
  it("keeps the screens online while only a request is slow, and lets the notice say so", () => {
    expect(reachOf({ ...connected, stalled: true })).toEqual({
      reach: "online",
      notice: "reconnecting",
    });
  });

  it("calls a lost socket reconnecting for screens and notice alike", () => {
    expect(reachOf({ ...connected, socketLost: true, stalled: true })).toEqual({
      reach: "reconnecting",
      notice: "reconnecting",
    });
  });

  it("stays offline for a launch that never reached the server", () => {
    expect(reachOf({ offlinePhase: true, socketLost: true, stalled: true })).toEqual({
      reach: "offline",
      notice: "offline",
    });
  });

  it("is online with the socket up and nothing waiting", () => {
    expect(reachOf(connected)).toEqual({ reach: "online", notice: "online" });
  });
});

describe("observe", () => {
  it("keeps a doubt raised after a check went out when that check answers", () => {
    const state = [
      ["doubted", 3],
      ["coreDoubted", 4],
      ["answered", 2],
    ] as const satisfies ReadonlyArray<readonly [Observation, number]>;

    const settled = state.reduce<Reachability>(
      (current, [seen, at]) => observe(current, seen, at),
      ANSWERING,
    );

    expect(settled.mediaDoubt).toBe(3);
    expect(settled.coreDoubt).toBe(4);
    expect(observe(settled, "failed", 5)).toMatchObject({
      failures: 1,
      mediaDoubt: null,
      coreDoubt: null,
    });
  });
});
