import { describe, expect, it } from "vitest";

import { undoList } from "./undo";

const nothing = (): void => undefined;

/** Whether something is over once everything that waits for nothing else is. */
const isOver = async (over: Promise<void>): Promise<boolean> =>
  Promise.race([
    over.then(() => true),
    new Promise<boolean>((resolve) => {
      setTimeout(() => resolve(false), 0);
    }),
  ]);

describe("what is asked of the photos", () => {
  it("is over once the changes made by then are, and what is being taken back", async () => {
    const undos = undoList();
    const one = undos.add(["a", "b"], nothing);
    const other = undos.add(["c"], nothing);
    const back = Promise.withResolvers<void>();
    const changed = undos.settled();

    one.settle(null);
    expect(await isOver(changed)).toBe(false);
    other.settle(() => back.promise);
    expect(await isOver(changed)).toBe(true);

    other.takeBack();

    const undone = undos.settled();

    expect(await isOver(undone)).toBe(false);
    back.resolve();
    expect(await isOver(undone)).toBe(true);
  });

  it("is over at once when nothing is asked", async () => {
    expect(await isOver(undoList().settled())).toBe(true);
  });
});
