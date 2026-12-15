import { act } from "react";
import { create } from "react-test-renderer";
import type { ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useMoveWait } from "./move-wait";

const WAIT_MS = 10_000;

/** A screen that waits for the answer to `waiting`, giving up as `giveUp` says. */
const Waiting = ({
  waiting,
  giveUp,
}: {
  readonly waiting: number | null;
  readonly giveUp: (move: number) => void;
}) => {
  useMoveWait(waiting, WAIT_MS, giveUp);

  return null;
};

/** A screen waiting as `waiting` and `giveUp` say, which each `show` renders anew. */
const screen = () => {
  let rendered: ReactTestRenderer | null = null;

  return {
    show: (waiting: number | null, giveUp: (move: number) => void): void => {
      const element = <Waiting waiting={waiting} giveUp={giveUp} />;

      act(() => {
        if (rendered === null) rendered = create(element);
        else rendered.update(element);
      });
    },
    pass: (ms: number): void => {
      act(() => {
        vi.advanceTimersByTime(ms);
      });
    },
  };
};

describe("waiting for a move's answer", () => {
  beforeEach(() => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives up at its time though what it tells changes meanwhile, as this device's reports", () => {
    const gaveUp: Array<string> = [];
    const { show, pass } = screen();

    show(1, (move) => gaveUp.push(`first ${String(move)}`));
    pass(6_000);
    show(1, (move) => gaveUp.push(`second ${String(move)}`));
    pass(WAIT_MS - 6_000 - 1);

    expect(gaveUp).toStrictEqual([]);
    pass(1);
    expect(gaveUp).toStrictEqual(["second 1"]);
  });

  it("waits anew for a newer move, and not at all once the answer came", () => {
    const gaveUp: Array<number> = [];
    const { show, pass } = screen();
    const giveUp = (move: number) => gaveUp.push(move);

    show(1, giveUp);
    pass(6_000);
    show(2, giveUp);
    pass(WAIT_MS - 1);
    expect(gaveUp).toStrictEqual([]);
    pass(1);
    show(3, giveUp);
    pass(5_000);
    show(null, giveUp);
    pass(WAIT_MS);

    expect(gaveUp).toStrictEqual([2]);
  });
});
