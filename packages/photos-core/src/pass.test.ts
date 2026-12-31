import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { photoPass } from "./pass";
import type { IssuedPass } from "./pass";

const HOUR = 3_600_000;

/** A core that answers with a pass, or refuses, and counts how often it was asked. */
const coreOf = (answer: (asked: number) => IssuedPass | null) => {
  let asked = 0;

  return {
    asked: () => asked,
    ask: (): Promise<IssuedPass> => {
      asked += 1;

      const pass = answer(asked);

      return pass === null ? Promise.reject(new Error("refused")) : Promise.resolve(pass);
    },
  };
};

const nothing = (): void => undefined;

describe("the pass that opens photos", () => {
  beforeEach(() => vi.useFakeTimers({ now: 0 }));
  afterEach(() => vi.useRealTimers());

  it("asks for the next one before the last one ends", async () => {
    const core = coreOf((asked) => ({ ticket: `t${asked}`, expiresAt: Date.now() + 3 * HOUR }));
    const pass = photoPass(core.ask);
    const stop = pass.subscribe(nothing);

    await vi.advanceTimersByTimeAsync(0);
    expect(pass.get()).toBe("t1");

    await vi.advanceTimersByTimeAsync(2.9 * HOUR);
    expect(pass.get()).toBe("t1");

    await vi.advanceTimersByTimeAsync(0.09 * HOUR);
    expect(pass.get()).toBe("t2");
    stop();

    await vi.advanceTimersByTimeAsync(10 * HOUR);
    expect(core.asked()).toBe(2);
  });

  it("keeps the last one while the server gives none, and tries again", async () => {
    const core = coreOf((asked) =>
      asked === 2 ? null : { ticket: `t${asked}`, expiresAt: Date.now() + 3 * HOUR },
    );

    const pass = photoPass(core.ask);
    const stop = pass.subscribe(nothing);

    await vi.advanceTimersByTimeAsync(0);
    await pass.renew();
    expect(pass.get()).toBe("t1");

    await vi.advanceTimersByTimeAsync(10_000);
    expect(pass.get()).toBe("t3");
    stop();
  });

  it("asks once for every picture that was refused at the same time", async () => {
    const core = coreOf((asked) => ({ ticket: `t${asked}`, expiresAt: Date.now() + HOUR }));
    const pass = photoPass(core.ask);
    const stop = pass.subscribe(nothing);

    await vi.advanceTimersByTimeAsync(0);
    await Promise.all([pass.renew(), pass.renew(), pass.renew()]);
    expect(core.asked()).toBe(2);
    stop();
  });

  it("asks for one that was due while the device slept, whose timers stood still", async () => {
    const core = coreOf((asked) => ({ ticket: `t${asked}`, expiresAt: Date.now() + 3 * HOUR }));
    const pass = photoPass(core.ask);
    const stop = pass.subscribe(nothing);

    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(2 * HOUR);
    pass.catchUp();
    await vi.advanceTimersByTimeAsync(0);
    expect(pass.get()).toBe("t1");

    vi.setSystemTime(8 * HOUR);
    pass.catchUp();
    await vi.advanceTimersByTimeAsync(0);
    expect(pass.get()).toBe("t2");
    stop();
  });

  it("does not ask over and over when this device's clock is ahead of the server's", async () => {
    const core = coreOf(() => ({ ticket: "t", expiresAt: Date.now() - HOUR }));
    const stop = photoPass(core.ask).subscribe(nothing);

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(core.asked()).toBeLessThanOrEqual(6);
    stop();
  });
});
