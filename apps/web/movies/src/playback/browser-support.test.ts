import { describe, expect, it } from "vitest";

import { answerWait } from "./browser-support";

/** A promise that settles after `ms`. */
const after = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** How long `run` takes, in milliseconds. */
const timed = async (run: () => Promise<void>): Promise<number> => {
  const start = performance.now();

  await run();

  return performance.now() - start;
};

describe("answerWait", () => {
  it("waits for a question asked until it is answered", async () => {
    const wait = answerWait(1000);
    let answered = false;

    void wait.asked(
      (async () => {
        await after(20);
        answered = true;
      })(),
    );

    await wait.answered();

    expect(answered).toBe(true);
  });

  it("waits for nothing when nothing is unanswered", async () => {
    const wait = answerWait(1000);

    await wait.asked(after(1));

    expect(await timed(wait.answered)).toBeLessThan(50);
  });

  it("starts without an answer that never comes, and does not wait for it again", async () => {
    const wait = answerWait(60);

    void wait.asked(new Promise<never>(() => undefined));

    expect(await timed(wait.answered)).toBeGreaterThanOrEqual(55);
    expect(await timed(wait.answered)).toBeLessThan(30);
  });

  it("waits for a question asked after an earlier one was waited out", async () => {
    const wait = answerWait(60);
    let answered = false;

    void wait.asked(new Promise<never>(() => undefined));
    await wait.answered();
    void wait.asked(
      (async () => {
        await after(20);
        answered = true;
      })(),
    );
    await wait.answered();

    expect(answered).toBe(true);
  });
});
