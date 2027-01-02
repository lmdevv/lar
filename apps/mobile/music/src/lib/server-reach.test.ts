import { describe, expect, it } from "vitest";

import { ANSWERING, observe, reachOf } from "./server-reach";
import type { Observation, Reachability } from "./server-reach";

const connected = { offlinePhase: false, socketLost: false };

describe("reachOf", () => {
  it("calls a lost socket reconnecting", () => {
    expect(reachOf({ ...connected, socketLost: true })).toBe("reconnecting");
  });

  it("stays offline for a launch that never reached the server", () => {
    expect(reachOf({ offlinePhase: true, socketLost: true })).toBe("offline");
  });

  it("is online with the socket up", () => {
    expect(reachOf(connected)).toBe("online");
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
