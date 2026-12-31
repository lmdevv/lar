import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { afterLoss, afterStall, firstTry, getOver, patienceFor, startOver } from "./tries";
import type { Help, PictureFailure, Tries } from "./tries";

const MINUTE = 60_000;

/** What becomes of each load of a file; `hung` is one that nothing ever comes of. */
type Answer = Exclude<PictureFailure, "stalled"> | "drawn" | "hung";

const nothing = (): void => undefined;

interface Ways {
  /** How long each load takes to fail, in milliseconds. */
  readonly loading?: number;
  /** How long the server takes to say why one failed. */
  readonly checking?: number;
  /** Has `fail` tell the image that its load number `asked` failed, at once by default. */
  readonly onFail?: (asked: number, fail: () => void) => void;
}

/**
 * An image that loads as the page has it do, each time with the next of `answers`, then the last. As
 * in the page, all that happens to it in one turn is there before anything is done about it.
 */
const imageOf = (
  answers: ReadonlyArray<Answer>,
  { loading = 0, checking = 0, onFail = (_, fail) => fail() }: Ways = {},
) => {
  let tries = firstTry("a");
  let drawnUp: Tries | null = null;
  let asked = 0;
  let renewed = 0;
  /** How many questions why are open. */
  let checks = 0;
  let last: Answer = "drawn";
  let endLoad = nothing;
  let endWait = nothing;
  let hasLeft = false;

  const help: Help = {
    whyFailed: async (_, signal) => {
      const why = last === "drawn" || last === "hung" ? "gone" : last;

      checks += 1;
      signal.addEventListener("abort", () => void (checks -= 1));

      if (checking > 0) await new Promise((done) => setTimeout(done, checking));

      return why;
    },
    renewPass: () => {
      renewed += 1;

      return Promise.resolve();
    },
  };

  const draw = (): void => {
    if (drawnUp === tries) return;

    const isNew = drawnUp?.attempt !== tries.attempt;
    const from = tries;

    endWait();
    drawnUp = tries;
    endWait = getOver(from, help, (next) => change((now) => (now === from ? next : now)));

    if (isNew) load(tries);
  };

  const change = (next: (now: Tries) => Tries): void => {
    if (hasLeft) return;

    tries = next(tries);
    queueMicrotask(draw);
  };

  const load = (now: Tries): void => {
    const { attempt } = now;

    asked += 1;
    last = answers[Math.min(asked, answers.length) - 1] ?? "drawn";
    endLoad();
    endLoad = nothing;

    if (last === "drawn") return;

    const after = last === "hung" ? afterStall : afterLoss;
    const fail = (): void => change((from) => after(from, attempt));

    const timer = setTimeout(
      () => onFail(asked, fail),
      last === "hung" ? patienceFor(now) : loading,
    );

    endLoad = () => clearTimeout(timer);
  };

  draw();

  return {
    asked: () => asked,
    renewed: () => renewed,
    checks: () => checks,
    /** Why it is not tried any more by itself, or how it goes. */
    state: () => (tries.state.kind === "over" ? tries.state.why : tries.state.kind),
    leave: () => {
      hasLeft = true;
      endLoad();
      endWait();
    },
    /** The person or the connection is back. */
    comeBack: () => change(startOver),
  };
};

describe("getting over a picture that failed", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each([
    { answer: "gone", tries: 4 },
    { answer: "refused", tries: 4 },
    { answer: "unreadable", tries: 3 },
    { answer: "unavailable", tries: 7 },
    { answer: "hung", tries: 4 },
  ] as const)(
    "ends after $tries tries when each is $answer, and has them anew once the person is back",
    async ({ answer, tries }) => {
      const image = imageOf([answer]);

      await vi.advanceTimersByTimeAsync(60 * MINUTE);
      expect(image.asked()).toBe(tries);
      expect(image.state()).toBe(answer === "hung" ? "stalled" : answer);

      image.comeBack();
      await vi.advanceTimersByTimeAsync(60 * MINUTE);
      expect(image.asked()).toBe(2 * tries);
    },
  );

  it("draws one whose answers broke off, though the server says it has the file", async () => {
    const image = imageOf(["unreadable", "unreadable", "drawn"]);

    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(image.asked()).toBe(3);
    expect(image.state()).toBe("loading");
    image.comeBack();
    await Promise.resolve();
    expect(image.asked()).toBe(3);
  });

  it("draws one that broke off for too long once the connection is back", async () => {
    const image = imageOf(["unreadable", "unreadable", "unreadable", "drawn"]);

    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(image.state()).toBe("unreadable");
    image.comeBack();
    await Promise.resolve();
    expect([image.asked(), image.state()]).toEqual([4, "loading"]);
  });

  it("tries again at once when the person is back before the next try", async () => {
    const image = imageOf(["unavailable", "drawn"]);

    await vi.advanceTimersByTimeAsync(10);
    expect([image.asked(), image.state()]).toEqual([1, "waiting"]);
    image.comeBack();
    await Promise.resolve();
    expect(image.asked()).toBe(2);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(image.asked()).toBe(2);
  });

  it("starts over at a return while it finds out why, and drops that answer", async () => {
    const image = imageOf(["gone", "drawn"], { checking: 1000 });

    await vi.advanceTimersByTimeAsync(500);
    expect([image.asked(), image.state()]).toEqual([1, "lost"]);
    image.comeBack();
    await Promise.resolve();
    expect([image.asked(), image.state()]).toEqual([2, "loading"]);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect([image.asked(), image.state()]).toEqual([2, "loading"]);
  });

  it("has all its tries ahead of it after a return, whatever it is at then", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 60_000 }),
        fc.integer({ min: 0, max: 5000 }),
        fc.integer({ min: 0, max: 5000 }),
        async (at, loading, checking) => {
          const image = imageOf(["gone"], { loading, checking });

          await vi.advanceTimersByTimeAsync(at);

          const before = image.asked();
          // One on its way is the first of them.
          const isLoading = image.state() === "loading";

          image.comeBack();
          await vi.advanceTimersByTimeAsync(60 * MINUTE);
          expect(image.asked() - before).toBe(isLoading ? 3 : 4);
          expect(image.state()).toBe("gone");
        },
      ),
    );
  });

  it.each(["gone", "hung"] as const)(
    "has all its tries ahead of it after a return in the same moment as its last failure (%s)",
    async (answer) => {
      const orders: ReadonlyArray<(fail: () => void, comeBack: () => void) => void> = [
        (fail, comeBack) => {
          comeBack();
          fail();
        },
        (fail, comeBack) => {
          fail();
          comeBack();
        },
        // Each seen by the page before the other.
        (fail, comeBack) => {
          comeBack();
          setTimeout(fail);
        },
        (fail, comeBack) => {
          fail();
          setTimeout(comeBack);
        },
      ];

      const counts = orders.map((order) => {
        const image = imageOf([answer, answer, answer, answer, "drawn"], {
          onFail: (asked, fail) => (asked === 4 ? order(fail, image.comeBack) : fail()),
        });

        return () => [image.asked(), image.state()];
      });

      await vi.advanceTimersByTimeAsync(60 * MINUTE);
      expect(counts.map((count) => count())).toEqual(orders.map(() => [5, "loading"]));
    },
  );

  it("asks no more why it failed once it has left the page, or has started over", async () => {
    const image = imageOf(["gone"], { checking: 1000 });

    await vi.advanceTimersByTimeAsync(500);
    expect(image.checks()).toBe(1);
    image.comeBack();
    await Promise.resolve();
    expect(image.checks()).toBe(0);
    await vi.advanceTimersByTimeAsync(500);
    expect(image.checks()).toBe(1);
    image.leave();
    expect(image.checks()).toBe(0);
  });

  it("lets nothing that comes late of an earlier try count for the one that loads now", () => {
    const now = { ...firstTry("a"), attempt: 1, failed: 1 };

    expect([afterLoss(now, 0), afterStall(now, 0)]).toEqual([now, now]);
    expect(afterLoss(now, 1).state).toEqual({ kind: "lost" });
    expect(afterStall(now, 1).failed).toBe(2);
  });

  it("gets a new pass for one that ended", async () => {
    const image = imageOf(["refused", "drawn"]);

    await vi.advanceTimersByTimeAsync(1100);
    expect([image.renewed(), image.asked()]).toEqual([1, 2]);
  });

  it("asks for nothing once it has left the page", async () => {
    const image = imageOf(["gone"]);

    await vi.advanceTimersByTimeAsync(10);
    image.leave();
    image.comeBack();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(image.asked()).toBe(1);
  });

  it("waits longer for each try that nothing came of, to a limit", () => {
    const patience = [0, 1, 2, 3].map((failed) => patienceFor({ ...firstTry("a"), failed }));

    expect(patience).toEqual([30_000, 60_000, 120_000, 120_000]);
  });
});
