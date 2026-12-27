import { describe, expect, it } from "vitest";

import { FileRefused } from "./file-refused";
import { openHasher } from "./hasher";
import type { HashAnswer, HashRequest } from "./hasher";

/** The page's end of a worker that answers, breaks, and is ended as a test says. */
class Desk extends EventTarget implements Pick<Worker, "postMessage" | "terminate"> {
  readonly asked: Array<HashRequest> = [];
  isEnded = false;

  postMessage(request: HashRequest): void {
    this.asked.push(request);
  }

  terminate(): void {
    this.isEnded = true;
  }

  answer(answer: HashAnswer): void {
    this.dispatchEvent(new MessageEvent("message", { data: answer }));
  }
}

const open = () => {
  const desks: Array<Desk> = [];

  const hasher = openHasher(() => {
    const desk = new Desk();

    desks.push(desk);

    return desk;
  });

  return { hasher, desks };
};

const file = new File(["x"], "a.jpg");

const never = new AbortController().signal;

describe("the hasher", () => {
  it("answers each file with its own hash, from one worker", async () => {
    const { hasher, desks } = open();

    hasher.load();

    const [first, second] = [hasher.hash(file, never), hasher.hash(file, never)];
    const [desk] = desks;
    const [one, two] = desk?.asked ?? [];

    desk?.answer({ id: two?.id ?? 0, sha256: "two" });
    desk?.answer({ id: one?.id ?? 0, sha256: "one" });
    await expect(first).resolves.toBe("one");
    await expect(second).resolves.toBe("two");
    expect(desks).toHaveLength(1);
  });

  it("refuses a file that cannot be read any more", async () => {
    const { hasher, desks } = open();
    const hashed = hasher.hash(file, never);

    desks[0]?.answer({ id: desks[0].asked[0]?.id ?? 0, sha256: null });
    await expect(hashed).rejects.toBeInstanceOf(FileRefused);
  });

  it("says that it could not start, and starts another worker for the next file", async () => {
    const { hasher, desks } = open();
    const hashed = [hasher.hash(file, never), hasher.hash(file, never)];

    desks[0]?.dispatchEvent(new Event("error"));

    await Promise.all(
      hashed.map((each) => expect(each).rejects.toThrow("Uploading doesn't work now.")),
    );

    const next = hasher.hash(file, never);

    expect(desks).toHaveLength(2);
    desks[1]?.answer({ id: desks[1].asked[0]?.id ?? 0, sha256: "next" });
    await expect(next).resolves.toBe("next");
  });

  it("stops reading once nobody waits for a file, and is ready for the next", async () => {
    const { hasher, desks } = open();
    const stops = [new AbortController(), new AbortController()];
    const hashed = stops.map(({ signal }) => hasher.hash(file, signal));

    stops[0]?.abort();
    await expect(hashed[0]).rejects.toThrow();
    expect(desks[0]?.isEnded).toBe(false);
    stops[1]?.abort();
    await expect(hashed[1]).rejects.toThrow();
    expect(desks.map(({ isEnded }) => isEnded)).toEqual([true, false]);
    hasher.close();
    expect(desks.map(({ isEnded }) => isEnded)).toEqual([true, true]);
  });
});
