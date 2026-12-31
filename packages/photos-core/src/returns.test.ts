import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { returnsOf, returnsTogether } from "./returns";
import type { OnConnection } from "./returns";

const TOGETHER_MS = 10_000;

/** Someone who hears of returns, and how often they did. */
const hearerOf = ({ listen }: Pick<ReturnType<typeof returnsTogether>, "listen">) => {
  let count = 0;
  const leave = listen(() => void (count += 1));

  return { leave, count: () => count };
};

describe("returns to the page", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("are told at once, and those that follow closely as one", () => {
    const returns = returnsTogether();
    const hearer = hearerOf(returns);

    returns.onReturn();
    expect(hearer.count()).toBe(1);

    for (let count = 0; count < 9; count += 1) {
      vi.advanceTimersByTime(1000);
      returns.onReturn();
    }

    expect(hearer.count()).toBe(1);
    vi.advanceTimersByTime(999);
    expect(hearer.count()).toBe(1);
    vi.advanceTimersByTime(1);
    expect(hearer.count()).toBe(2);
    vi.advanceTimersByTime(TOGETHER_MS * 6);
    expect(hearer.count()).toBe(2);
    returns.onReturn();
    expect(hearer.count()).toBe(3);
  });

  it("are told at once after a sleep in which the steady clock stood still", () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });

    const steady = vi.spyOn(performance, "now").mockReturnValue(5000);
    const returns = returnsTogether();
    const hearer = hearerOf(returns);

    returns.onReturn();
    vi.setSystemTime(Date.now() + TOGETHER_MS * 6);
    returns.onReturn();
    expect(hearer.count()).toBe(2);
    steady.mockRestore();
  });

  it("are told at once after a sleep in which the timer of the ones before stood still", () => {
    const returns = returnsTogether();
    const hearer = hearerOf(returns);

    returns.onReturn();
    vi.advanceTimersByTime(1000);
    returns.onReturn();
    expect(hearer.count()).toBe(1);
    vi.setSystemTime(Date.now() + TOGETHER_MS * 6);
    returns.onReturn();
    expect(hearer.count()).toBe(2);

    // The next ones wait as long after this as after any, and not for that old timer.
    vi.advanceTimersByTime(1000);
    returns.onReturn();
    vi.advanceTimersByTime(TOGETHER_MS - 1001);
    expect(hearer.count()).toBe(2);
    vi.advanceTimersByTime(1);
    expect(hearer.count()).toBe(3);
  });

  it("each reach everyone who is there, once and in time, and no one who came later or left", () => {
    const step = fc.oneof(
      fc.constantFrom("return", "return", "come", "leave"),
      fc.integer({ min: 1, max: 12_000 }),
    );

    fc.assert(
      fc.property(fc.array(step, { minLength: 1, maxLength: 40 }), (steps) => {
        const returns = returnsTogether();

        /** Everyone there, and how long the return they are yet to hear of is ago. */
        const there: Array<{ hearer: ReturnType<typeof hearerOf>; heard: number; since: number }> =
          [];

        /** Everyone who left, and how often they had heard of a return by then. */
        const gone: Array<{ hearer: ReturnType<typeof hearerOf>; heard: number }> = [];

        const look = (): void => {
          for (const each of gone) expect(each.hearer.count()).toBe(each.heard);

          for (const each of there) {
            const count = each.hearer.count();

            // Heard only with a return to hear of, and of all of them at once.
            expect(count - each.heard).toBeLessThanOrEqual(each.since < 0 ? 0 : 1);

            if (count > each.heard) each.since = -1;

            each.heard = count;
            expect(each.since).toBeLessThan(TOGETHER_MS);
          }
        };

        for (const what of steps) {
          if (what === "come") there.push({ hearer: hearerOf(returns), heard: 0, since: -1 });
          else if (what === "leave") {
            const [first] = there.splice(0, 1);

            if (first !== undefined) {
              first.hearer.leave();
              gone.push(first);
            }
          } else if (what === "return") {
            for (const each of there) each.since = Math.max(0, each.since);

            returns.onReturn();
          } else {
            vi.advanceTimersByTime(what);

            for (const each of there) if (each.since >= 0) each.since += what;
          }

          look();
        }
      }),
      { numRuns: 1000 },
    );
  });
});

/** A device whose person and connection come and go as the test says. */
const deviceOf = () => {
  const presence = new Set<() => void>();
  const connection = new Set<Parameters<OnConnection>[0]>();

  const listen = returnsOf(
    (onReturn) => {
      presence.add(onReturn);

      return () => void presence.delete(onReturn);
    },
    (listener) => {
      connection.add(listener);

      return async () => void connection.delete(listener);
    },
  );

  return {
    listen,
    comeBack: () => {
      for (const onReturn of presence) onReturn();
    },
    connect: (connected: boolean) => {
      for (const listener of connection) listener({ connected });
    },
    following: () => [presence.size, connection.size],
  };
};

describe("returns to a client", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("are the person's, and the server's from after it was out of reach", () => {
    const device = deviceOf();
    const hearer = hearerOf(device);

    device.connect(true);
    expect(hearer.count()).toBe(0);
    device.connect(false);
    expect(hearer.count()).toBe(0);
    device.connect(true);
    expect(hearer.count()).toBe(1);

    vi.advanceTimersByTime(TOGETHER_MS);
    device.connect(true);
    expect(hearer.count()).toBe(1);
    device.comeBack();
    expect(hearer.count()).toBe(2);
  });

  it("are followed once for everyone, and only while someone listens", () => {
    const device = deviceOf();

    expect(device.following()).toEqual([0, 0]);

    const one = hearerOf(device);
    const other = hearerOf(device);

    expect(device.following()).toEqual([1, 1]);
    one.leave();
    expect(device.following()).toEqual([1, 1]);
    device.comeBack();
    expect([one.count(), other.count()]).toEqual([0, 1]);
    other.leave();
    expect(device.following()).toEqual([0, 0]);
  });
});
