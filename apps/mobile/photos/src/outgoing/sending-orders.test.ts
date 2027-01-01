import * as fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { isFree, makeSender } from "./sending";
import type { Parcel, Phone, Purpose, Sending } from "./sending";

const PHOTOS = ["a", "b"] as const;

const parcelOf = (id: string): Parcel => ({
  photo: {
    file: { photoId: id, version: "1", rendition: "original", seal: "s" },
    name: id,
    bytes: 9,
  },
  clip: null,
  isVideo: false,
});

/** What was sent last. */
interface Sent {
  readonly purpose: Purpose;
  readonly photo: string;
  readonly isLost: boolean;
}

/** A sender whose phone answers only when told to, and the rules it is held to at each word. */
class World {
  readonly folders = new Set<object>();
  readonly said: Array<Sending> = [];
  /** What it said against the rules. Nothing is thrown there, as the sender would catch it. */
  readonly wrong: Array<Sending> = [];
  /** The questions that are open, the first one asked first. Each is answered well or not. */
  private readonly open: Array<(isWell: boolean) => void> = [];
  /** What the sending on its way may be ended by. */
  private signal: AbortSignal | null = null;
  private seen: string | null = null;
  private isMoving = false;
  private sent: Sent | null = null;

  private readonly phone: Phone = {
    askToAdd: () => this.ask(true, false),
    save: () => this.ask(undefined),
    share: ([file], signal) => {
      // The sheet comes only over its own photo, and only while that rests.
      if (file !== this.seen || this.isMoving) this.wrong.push(this.sender.getSnapshot());

      return Promise.race([
        this.ask(undefined),
        new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve())),
      ]);
    },
    hasRoom: () => this.ask(true, false),
    makeRoom: () => {
      const folder = {};

      this.folders.add(folder);

      return {
        load: (address, _, signal, onBytes) => {
          this.signal = signal;
          onBytes(3, 9);

          return this.ask(address);
        },
        clear: () => void this.folders.delete(folder),
      };
    },
    clearAll: () => this.folders.clear(),
  };

  private readonly sender = makeSender(this.phone, {
    addressOf: ({ photoId }) => photoId,
    whyFailed: async () => "gone",
    renewPass: async () => undefined,
  });

  constructor() {
    this.see("a", false);
    this.sender.subscribe(() => {
      this.said.push(this.sender.getSnapshot());
      this.look();
    });
  }

  /** Waits to be told: then it answers `well`, or `ill`, which is a failure when there is none. */
  private ask<A>(well: A, ill?: A): Promise<A> {
    return new Promise((resolve, reject) => {
      this.open.push((isWell) => {
        if (isWell) resolve(well);
        else if (ill === undefined) reject(new Error("No"));
        else resolve(ill);
      });
    });
  }

  /**
   * Nothing is said or offered of a photo that is gone, or of a share whose photo is not seen. An
   * open sheet may stay over another photo, but not over none.
   */
  private isRight(now: Sending): boolean {
    if (now.kind === "handing") return now.purpose === "save" || this.seen !== null;

    if (now.kind !== "loading" && now.kind !== "failed") return true;

    return (
      this.sent?.purpose === now.purpose &&
      !this.sent.isLost &&
      (now.purpose === "save" || this.sent.photo === this.seen)
    );
  }

  look(): void {
    const now = this.sender.getSnapshot();

    if (!this.isRight(now)) this.wrong.push(now);
  }

  send(purpose: Purpose, photo: string): void {
    const isSent = isFree(this.sender.getSnapshot()) && (purpose === "save" || photo === this.seen);

    if (isSent) this.sent = { purpose, photo, isLost: false };

    this.sender.send(purpose, parcelOf(photo));

    if (isSent) expect(isFree(this.sender.getSnapshot())).toBe(false);
  }

  /** Presses Share or Save on the photo that is seen. */
  press(purpose: Purpose): void {
    if (this.seen !== null) this.send(purpose, this.seen);
  }

  /** Presses Try again, when that is offered. */
  again(): void {
    const now = this.sender.getSnapshot();

    if (now.kind === "failed") this.send(now.purpose, now.parcel.photo.file.photoId);
  }

  see(photo: string | null, isMoving: boolean): void {
    const before = this.sender.getSnapshot();
    const count = this.said.length;
    const isOfShare = "purpose" in before && before.purpose === "share";

    this.seen = photo;
    this.isMoving = isMoving;
    this.sender.see(photo, isMoving);

    if (isOfShare) return;

    // It ends no save, and says nothing when nothing is on its way.
    expect(this.said).toHaveLength(count);
    expect(this.sender.getSnapshot()).toBe(before);

    if (before.kind === "loading") expect(this.signal?.aborted).toBe(false);
  }

  lose(photo: string): void {
    if (this.sent?.photo === photo) this.sent = { ...this.sent, isLost: true };

    this.sender.lose(photo);
  }

  stop(): void {
    this.sender.stop();
    expect(this.sender.getSnapshot()).toEqual({ kind: "idle" });
  }

  /** Answers the last question, or the first, which may be of something that was ended since. */
  answer(isWell: boolean, isLast: boolean): void {
    (isLast ? this.open.pop() : this.open.shift())?.(isWell);
  }

  /** Answers all that is asked, and what is asked after that. */
  private async answerAll(isWell: boolean): Promise<void> {
    for (const answer of this.open.splice(0)) answer(isWell);

    await vi.runAllTimersAsync();

    if (this.open.length > 0) await this.answerAll(isWell);
  }

  /** Lets all that is on its way come to an end, which it has to, also when no page ever rests. */
  async finish(): Promise<void> {
    await this.answerAll(true);
    expect(isFree(this.sender.getSnapshot())).toBe(true);
    expect(this.folders.size).toBe(0);
  }

  /** Ends the session, after which nothing is left or said, whatever is answered yet. */
  async end(isWell: boolean): Promise<void> {
    this.sender.end();

    const count = this.said.length;

    expect(this.folders.size).toBe(0);

    await this.answerAll(isWell);
    expect(this.folders.size).toBe(0);
    expect(this.said).toHaveLength(count);
    expect(this.sender.getSnapshot()).toEqual({ kind: "idle" });
  }
}

const photo = fc.constantFrom(...PHOTOS);

const purpose = fc.constantFrom("save", "share");

/** Thrice in four times, as most runs are to go somewhere. */
const isMostly = fc.nat(3).map((nth) => nth > 0);

/** One thing that happens: a press, a swipe, what the server or the phone says, or time. */
const step = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("press"), purpose }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("send"), purpose, photo }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("again") }) },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("see"),
      photo: fc.option(photo, { freq: 4 }),
      isMoving: fc.boolean(),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("lose"), photo }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("stop") }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("end"), isWell: isMostly }) },
  {
    weight: 7,
    arbitrary: fc.record({ kind: fc.constant("answer"), isWell: isMostly, isLast: isMostly }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("wait"), ms: fc.nat(40_000) }) },
);

type Step = typeof step extends fc.Arbitrary<infer Each> ? Each : never;

const take = async (world: World, one: Step): Promise<void> => {
  if (one.kind === "press") world.press(one.purpose);
  else if (one.kind === "send") world.send(one.purpose, one.photo);
  else if (one.kind === "see") world.see(one.photo, one.isMoving);
  else if (one.kind === "lose") world.lose(one.photo);
  else if (one.kind === "answer") world.answer(one.isWell, one.isLast);
  else if (one.kind === "end") await world.end(one.isWell);
  else if (one.kind === "again") world.again();
  else if (one.kind === "stop") world.stop();

  await vi.advanceTimersByTimeAsync(one.kind === "wait" ? one.ms : 0);
  world.look();
  expect(world.wrong).toEqual([]);
};

beforeEach(() => void vi.useFakeTimers());

afterEach(() => void vi.useRealTimers());

it("says nothing out of place, whatever the order the person, the server, and the phone act in", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(step, { maxLength: 40, size: "max" }), async (steps) => {
      const world = new World();

      await steps.reduce((last, one) => last.then(() => take(world, one)), Promise.resolve());
      await world.finish();
      expect(world.wrong).toEqual([]);
      await world.end(true);
    }),
    { numRuns: 1000 },
  );
}, 60_000);
