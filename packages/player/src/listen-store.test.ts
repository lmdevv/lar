import { describe, expect, it } from "vitest";

import { slotListens } from "./listen-store";
import type { ListenSlot } from "./listen-store";
import type { EndedListen } from "./playback-controller";

/** A keychain entry: text that outlives the app. */
class KeychainEntry implements ListenSlot {
  text: string | null = null;

  read = (): string | null => this.text;

  write = (text: string | null): void => {
    this.text = text;
  };
}

const listenTo = (trackId: string): EndedListen => ({
  trackId,
  playbackId: null,
  startedAt: 1_000,
  endedAt: 2_000,
  heardMs: 1_000,
  end: "finished",
  autoplay: true,
  session: true,
  utcOffsetMinutes: 330,
});

describe("slotListens", () => {
  it("gives the next launch what the app kept, and takes it away once none is left", async () => {
    const entry = new KeychainEntry();

    slotListens(entry).keep([listenTo("a"), listenTo("b")]);

    const next = slotListens(entry);

    expect(await next.takeLeft()).toStrictEqual([listenTo("a"), listenTo("b")]);

    next.keep([]);

    expect(entry.text).toBeNull();
  });

  it("answers none for an entry it can't read", async () => {
    const entry = new KeychainEntry();

    entry.text = '[{"trackId":"a"}]';

    expect(await slotListens(entry).takeLeft()).toStrictEqual([]);
  });

  it("keeps starts only while the app runs without an entry", async () => {
    const kept = slotListens(null);

    kept.keep([listenTo("a")]);

    expect(await kept.takeLeft()).toStrictEqual([listenTo("a")]);
    expect(await slotListens(null).takeLeft()).toStrictEqual([]);
  });
});
