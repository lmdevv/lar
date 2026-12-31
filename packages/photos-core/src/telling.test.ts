import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PhotoId } from "./photo-id";
import { tellWith } from "./telling";
import type { Messages } from "./telling";
import { undoList } from "./undo";

const ANSWER_MS = 10_000;

const PHOTOS = [PhotoId.make("a")];

const nothing = (): void => undefined;

/** A client that keeps what it is asked to show. */
const open = () => {
  const undos = undoList();
  const shown: Array<{ words: string; stay: Parameters<Messages["success"]>[1] }> = [];
  const troubles: Array<Parameters<Messages["trouble"]>> = [];
  const gone: Array<string> = [];

  const tell = tellWith(undos, {
    success: (words, stay) => {
      shown.push({ words, stay });

      return () => void gone.push(words);
    },
    trouble: (...told) => void troubles.push(told),
    describe: String,
  });

  return { undos, tell, shown, troubles, gone };
};

describe("what a person is told of a change", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("offers Undo until the message goes, and takes the message away once it is taken", async () => {
    const { undos, tell, shown, gone } = open();
    const takeBack = vi.fn(async () => undefined);
    const onTaken = vi.fn(nothing);
    const change = tell.start(PHOTOS, onTaken);

    await change.turn;
    change.say("Photo archived", takeBack);
    expect(shown).toMatchObject([
      { words: "Photo archived", stay: { forMs: ANSWER_MS, answer: { label: "Undo" } } },
    ]);
    expect(gone).toEqual([]);

    shown[0]?.stay?.answer?.onPress();
    await undos.settled();
    expect(gone).toEqual(["Photo archived"]);
    expect(takeBack).toHaveBeenCalledTimes(1);
    expect(onTaken).toHaveBeenCalledTimes(1);

    // The message is gone by the client's hand too, which changes nothing.
    shown[0]?.stay?.onGone();
    expect(undos.isEmpty()).toBe(true);
  });

  it("forgets the change once its message is gone", () => {
    const { undos, tell, shown } = open();

    tell.start(PHOTOS, nothing).say("Photo archived", async () => undefined);
    expect(undos.isEmpty()).toBe(false);
    shown[0]?.stay?.onGone();
    expect(undos.isEmpty()).toBe(true);
  });

  it("keeps Undo as long for a change that is not told of", () => {
    const { undos, tell, shown } = open();

    tell.start(PHOTOS, nothing).say(null, async () => undefined);
    vi.advanceTimersByTime(ANSWER_MS - 1);
    expect(undos.isEmpty()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(undos.isEmpty()).toBe(true);
    expect(shown).toEqual([]);
  });

  it("has no button for what the person can't take back, whose Undo still says why", () => {
    const { undos, tell, shown } = open();

    tell.start(PHOTOS, nothing).say("Photo removed", async () => undefined, false);
    expect(shown).toMatchObject([{ stay: { forMs: ANSWER_MS, answer: null } }]);
    expect(undos.isEmpty()).toBe(false);
  });

  it("is a plain message when nothing was done", () => {
    const { undos, tell, shown } = open();

    tell.start(PHOTOS, nothing).say("Photo already archived", null);
    tell.start(PHOTOS, nothing).say(null, null);
    expect(shown).toEqual([{ words: "Photo already archived", stay: undefined }]);
    expect(undos.isEmpty()).toBe(true);
  });

  it("is nothing when the person took it back before the answer came", async () => {
    const { undos, tell, shown } = open();
    const takeBack = vi.fn(async () => undefined);
    const change = tell.start(PHOTOS, nothing);

    undos.takeLatest();
    change.say("Photo archived", takeBack);
    await undos.settled();
    expect(takeBack).toHaveBeenCalledTimes(1);
    expect(shown).toEqual([]);
  });

  it("offers to try again only where that can help", () => {
    const { tell, troubles } = open();
    const again = vi.fn(nothing);

    tell.trouble("Trip is gone");
    tell.trouble("Sign in again", again);
    expect(troubles).toEqual([
      ["Trip is gone"],
      ["Sign in again", { forMs: ANSWER_MS, answer: { label: "Try again", onPress: again } }],
    ]);
  });
});
