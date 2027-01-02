import { describe, expect, it } from "vitest";

import {
  endingOf,
  failedFor,
  lossOf,
  moreThan,
  percentOf,
  signLabelOf,
  spokenOf,
  summaryOf,
} from "./progress";
import type { PhoneProgress, PhotoFailed } from "./progress";

const progressOf = (some: Partial<PhoneProgress>): PhoneProgress => ({
  total: 0,
  uploaded: 0,
  had: 0,
  restored: 0,
  failed: 0,
  again: 0,
  waiting: 0,
  share: 0,
  going: false,
  away: false,
  left: [],
  failures: [],
  ...some,
});

const failed = (id: string, some: Partial<PhotoFailed>): PhotoFailed => ({
  id,
  name: `${id}.HEIC`,
  reason: "room",
  ...some,
});

describe("how the uploads go, as the app says it", () => {
  it("says how far they are", () => {
    const going = progressOf({ total: 30, uploaded: 12, share: 0.417, going: true });

    expect(signLabelOf(going)).toBe("Uploading, 41 percent");
    expect(signLabelOf({ ...going, away: true })).toBe("Reconnecting");
    expect(summaryOf({ ...going, going: false, failed: 2 })).toBe("12 files uploaded · 2 failed");
  });

  it("speaks when they begin, wait, and end, and not as they go on", () => {
    const going = progressOf({ total: 3, going: true });

    expect(spokenOf(progressOf({}))).toBe("");
    expect(spokenOf(going)).toBe("Uploading");
    expect(spokenOf({ ...going, uploaded: 1, share: 0.5 })).toBe("Uploading");
    expect(spokenOf({ ...going, away: true })).toBe("Reconnecting");
    expect(spokenOf(progressOf({ total: 3, uploaded: 2, failed: 1 }))).toBe(
      "2 files uploaded, 1 failed",
    );
  });

  it("ends in words only for what the timeline does not show", () => {
    expect(endingOf(progressOf({ total: 2, uploaded: 2 }))).toBeNull();
    expect(endingOf(progressOf({ total: 3, uploaded: 2, restored: 1 }))).toBe(
      "1 back from the trash",
    );
  });

  it("ends in one count, and keeps the others for the list and VoiceOver", () => {
    const ended = progressOf({ total: 6, uploaded: 2, had: 3, restored: 1 });

    expect(endingOf(ended)).toBe("3 already here");
    expect(summaryOf(ended)).toBe("2 files uploaded · 3 already here · 1 back from the trash");
  });

  it("is never at 100 percent while the server has not answered", () => {
    expect(percentOf(0.994)).toBe(99);
    expect(percentOf(1)).toBe(99);
    expect(signLabelOf(progressOf({ total: 1, share: 1, going: true }))).toBe(
      "Uploading, 99 percent",
    );
  });

  it("puts photos that failed for one reason together, in the server's words where it gave some", () => {
    const full = { reason: "room", message: "The server's disk is full" } as const;
    const photos = [failed("a", full), failed("b", { reason: "empty" }), failed("c", full)];

    expect(
      failedFor(photos).map(({ why, photos: same }) => [why, same.map(({ id }) => id)]),
    ).toEqual([
      ["The server's disk is full.", ["a", "c"]],
      ["This file is empty.", ["b"]],
    ]);
  });

  it("counts what a list does not name", () => {
    expect(moreThan(200, 1200)).toBe("and 1,000 more");
    expect(moreThan(3, 3)).toBeNull();
  });
});

describe("what forgetting the photos loses", () => {
  it("is nothing when none waits, whatever failed for good", () => {
    expect(lossOf(progressOf({}))).toBeNull();
    expect(lossOf(progressOf({ total: 260, uploaded: 10, failed: 250 }))).toBeNull();
  });

  it("is one short sentence on those that wait", () => {
    expect(lossOf(progressOf({ total: 9, failed: 3, waiting: 1 }))).toBe(
      "1 photo won’t be uploaded.",
    );
    expect(lossOf(progressOf({ total: 1300, waiting: 1200 }))).toBe(
      "1,200 photos won’t be uploaded.",
    );
  });
});
