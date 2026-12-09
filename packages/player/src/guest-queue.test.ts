import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { GuestQueue } from "./guest-queue";
import { entry } from "./testing/controller-harness";

describe("guest queue", () => {
  it("plays the whole shared album in order, without autoplay or repeat", async () => {
    const tracks = [entry("first", "first").track, entry("second", "second").track];
    const queue = new GuestQueue(tracks, () => {});
    expect(queue.state().entries.map((row) => row.track.id)).toEqual(["first", "second"]);
    await queue.jump("second");
    expect(queue.state()).toMatchObject({
      current: "second",
      autoplay: false,
      shuffle: false,
      repeat: "off",
      complete: true,
    });
    await queue.play(["first", "second"], 0, false);
    expect(queue.state().current).toBe("first");
  });
  it("a song link refuses another song and preserves its queue", async () => {
    const queue = new GuestQueue([entry("only", "only").track], () => {});
    await expect(queue.jump("another")).rejects.toThrow("This song isn't available");
    await expect(queue.track("another")).rejects.toThrow("This song isn't available");
    await expect(queue.play(["only", "another"], 1, false)).rejects.toThrow();
    expect(queue.state().entries.map((row) => row.track.id)).toEqual(["only"]);
    expect(queue.state().current).toBe("only");
  });
  it("never replaces an album with a subset or a reordered queue", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fc.string({ minLength: 1 }), { minLength: 2, maxLength: 20 }),
        async (ids) => {
          const queue = new GuestQueue(
            ids.map((id) => entry(id, id).track),
            () => {},
          );

          await expect(queue.play(ids.slice(1), 0, false)).rejects.toThrow();
          await expect(queue.play(ids.toReversed(), 0, true)).rejects.toThrow();
          expect(queue.state().entries.map((row) => row.track.id)).toEqual(ids);
        },
      ),
    );
  });
  it("shuffles only the shared songs, from the one it starts, and plays in order again after", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc
          .uniqueArray(fc.string({ minLength: 1 }), { minLength: 1, maxLength: 20 })
          .chain((ids) => fc.tuple(fc.constant(ids), fc.nat({ max: ids.length - 1 }))),
        async ([ids, start]) => {
          const queue = new GuestQueue(
            ids.map((id) => entry(id, id).track),
            () => {},
          );

          await queue.play(ids, start, true);
          const order = queue.state().entries.map((row) => row.track.id);
          expect(queue.state()).toMatchObject({ shuffle: true, current: ids[start] });
          expect(order[0]).toBe(ids[start]);
          expect(order.toSorted()).toEqual(ids.toSorted());

          // A song started from the list keeps shuffle on, then turning it off plays in order.
          await queue.play(ids, 0, undefined);
          expect(queue.state()).toMatchObject({ shuffle: true, current: ids[0] });
          await queue.play(ids, start, false);
          expect(queue.state()).toMatchObject({ shuffle: false, current: ids[start] });
          expect(queue.state().entries.map((row) => row.track.id)).toEqual(ids);
        },
      ),
    );
  });
});
