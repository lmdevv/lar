import type { PictureFailure } from "@lar-media/photos-core/tries";
import { describe, expect, it, vi } from "vitest";

import { askTogether } from "./ask-together";

/** A server that answers each question when the test says so. */
const serverOf = () => {
  const questions: Array<{
    readonly address: string;
    readonly answer: (why: PictureFailure) => void;
  }> = [];

  const ask = askTogether(
    (address, signal) =>
      new Promise((answer) => {
        questions.push({ address, answer });
        signal.addEventListener("abort", () => answer("unavailable"));
      }),
  );

  /** Every question so far that no answer was given to yet, answered by what `of` says. */
  const answerAll = async (of: (address: string) => PictureFailure, done = 0): Promise<void> => {
    const open = questions.slice(done);

    if (open.length === 0) return;

    for (const { address, answer } of open) answer(of(address));

    await new Promise((resolve) => setTimeout(resolve, 0));
    await answerAll(of, done + open.length);
  };

  return { questions, ask, answerAll };
};

const on = (): AbortSignal => new AbortController().signal;

const names = Array.from({ length: 500 }, (_, index) => `/photo/${index}`);

/** What is wrong with each file, whatever the others have. */
const whyOf = (address: string): PictureFailure => (address.endsWith("7") ? "unreadable" : "gone");

describe("why pictures failed", () => {
  it.each(["refused", "unavailable"] as const)(
    "is asked a few times for hundreds that are all %s",
    async (why) => {
      const { questions, ask, answerAll } = serverOf();
      const answers = Promise.all(names.map((name) => ask(name, on())));

      expect(questions).toHaveLength(4);
      await answerAll(() => why);
      expect(new Set(await answers)).toEqual(new Set([why]));
      expect(questions.length).toBeLessThanOrEqual(8);
    },
  );

  it("is asked of each when the answer is of that one alone", async () => {
    const { questions, ask, answerAll } = serverOf();

    const answers = Promise.all(names.map((name) => ask(name, on())));

    await answerAll(whyOf);
    expect(await answers).toEqual(names.map(whyOf));
    expect(questions.map(({ address }) => address)).toEqual(names);
  });

  it("is not asked for one that left, whose end answers for nobody else", async () => {
    const { questions, ask, answerAll } = serverOf();
    const leaving = new AbortController();
    const first = names.slice(0, 5).map((name) => ask(name, on()));
    const left = ask("/left", leaving.signal);
    const asked = ask("/asked", leaving.signal);

    leaving.abort();
    expect(await Promise.all([left, asked])).toEqual(["unavailable", "unavailable"]);
    await answerAll(() => "gone");
    expect(await Promise.all(first)).toEqual(Array.from({ length: 5 }, () => "gone"));
    expect(questions.map(({ address }) => address)).toEqual(names.slice(0, 5));
  });

  it("is still asked for the others when one leaves whose question is with the server", async () => {
    const { questions, ask, answerAll } = serverOf();
    const leaving = new AbortController();
    const first = names.slice(0, 4).map((name) => ask(name, on()));
    const left = ask("/left", leaving.signal);
    const others = names.slice(4, 8).map((name) => ask(name, on()));

    questions[0]?.answer("gone");
    // It is with the server now, and went out while the others waited.
    await vi.waitFor(() => expect(questions.at(-1)?.address).toBe("/left"));
    leaving.abort();
    expect(await left).toBe("unavailable");
    await answerAll(whyOf);
    expect(await Promise.all([...first, ...others])).toEqual(names.slice(0, 8).map(whyOf));
  });

  it("is asked anew for one that failed after the question went out", async () => {
    const { questions, ask } = serverOf();
    const answers = names.slice(0, 4).map((name) => ask(name, on()));
    const late = ask("/with-the-new-pass", on());

    questions[0]?.answer("refused");
    expect(await answers[0]).toBe("refused");
    await vi.waitFor(() => expect(questions).toHaveLength(5));
    questions[4]?.answer("unreadable");
    expect(questions[4]?.address).toBe("/with-the-new-pass");
    expect(await late).toBe("unreadable");
  });
});
