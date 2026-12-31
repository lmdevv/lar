import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { pictureCache } from "./picture-cache";
import { forgetPictures, ownerOf } from "./whose";

/** A phone with lucia's pictures on it. */
const phoneOfLucia = async () => {
  const pictures = new Set<string>();
  let note: string | null = null;

  const kept = pictureCache({
    clear: async () => {
      pictures.clear();

      return true;
    },
    note: {
      read: () => note,
      writeDurably: (_key, owner) => {
        note = owner;
      },
    },
  });

  await kept.handTo("lucia");
  pictures.add("hers");

  return { kept, pictures };
};

beforeEach(() => void vi.useFakeTimers());

afterEach(() => void vi.useRealTimers());

describe("the pictures on a phone", () => {
  it.each(["disconnected", "signedOut", "needsOwner", "withoutPhotos"] as const)(
    "are deleted when it is %s",
    async (phase) => {
      const { kept, pictures } = await phoneOfLucia();

      forgetPictures(kept, phase);
      await vi.advanceTimersByTimeAsync(0);
      expect([pictures.size, kept.isOf("lucia")]).toEqual([0, false]);
    },
  );

  it.each(["ready", "unreachable"] as const)("stay when it is %s", async (phase) => {
    const { kept, pictures } = await phoneOfLucia();

    forgetPictures(kept, phase);
    await vi.runAllTimersAsync();
    expect([pictures.size, kept.isOf("lucia")]).toEqual([1, true]);
  });

  it("are deleted too when they came after she signed out", async () => {
    const { kept, pictures } = await phoneOfLucia();

    forgetPictures(kept, "signedOut");
    await vi.advanceTimersByTimeAsync(100);
    pictures.add("one that was on its way");
    await vi.runAllTimersAsync();
    expect(pictures.size).toBe(0);
  });

  it("are not deleted from under the next one, who signed in at once", async () => {
    const { kept, pictures } = await phoneOfLucia();
    const callOff = forgetPictures(kept, "signedOut");

    callOff?.();
    await kept.handTo("aiko");
    pictures.add("aiko's");
    await vi.runAllTimersAsync();
    expect([pictures.size, kept.isOf("aiko")]).toEqual([1, true]);
  });
});

describe("whose the pictures are", () => {
  const mine = ownerOf("https://lar.example", { sessionId: "one" });

  it("is another one's in another session and on another server", () => {
    expect(ownerOf("https://lar.example", { sessionId: "two" })).not.toBe(mine);
    expect(ownerOf("https://other.example", { sessionId: "one" })).not.toBe(mine);
    expect(ownerOf("https://lar.example", { sessionId: "one" })).toBe(mine);
  });
});
