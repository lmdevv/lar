import { describe, expect, it } from "vitest";

import {
  announcementOf,
  measureOf,
  notUploadedOf,
  outcomeOf,
  reasonsOf,
  stateOf,
} from "./progress-words";
import type { Progress } from "./uploads";

const NONE = { count: 0, names: [] };

const progressOf = (some: Partial<Progress>): Progress => ({
  total: 0,
  uploaded: 0,
  had: 0,
  restored: 0,
  stopped: null,
  failed: 0,
  failures: [],
  leftOut: NONE,
  share: 0,
  going: false,
  looking: false,
  away: false,
  ...some,
});

describe("the words for how uploads go", () => {
  it("count what is through of what goes, each file once", () => {
    const going = progressOf({
      total: 2010,
      uploaded: 1200,
      had: 30,
      restored: 4,
      stopped: 10,
      share: 0.617,
      going: true,
    });

    expect(stateOf(going)).toBe("1,234 of 2,000");
    expect(announcementOf(going)).toBe("Uploading");
    expect(measureOf(going)).toBe(0.617);
  });

  it("say what is waited for, and measure nothing before there is something", () => {
    const looking = progressOf({ going: true, looking: true });
    const away = progressOf({ total: 3, going: true, away: true });

    expect(stateOf(looking)).toBe("Looking for photos");
    expect(announcementOf(looking)).toBe("Looking for photos");
    expect(measureOf(looking)).toBeNull();
    expect(stateOf(away)).toBe("Reconnecting");
    expect(announcementOf(away)).toBe("Reconnecting");
    // Files that are found are counted while more are looked for.
    expect(stateOf({ ...looking, total: 3 })).toBe("0 of 3");
    expect(announcementOf({ ...looking, total: 3 })).toBe("Uploading");
  });

  it("say what became of the files", () => {
    const over = progressOf({
      total: 12,
      uploaded: 5,
      had: 2,
      restored: 1,
      stopped: 3,
      failed: 1,
      leftOut: { count: 2, names: ["a.txt", "b.txt"] },
    });

    expect(outcomeOf(over)).toBe(
      "5 files uploaded · 2 already here · 1 back from the trash · 3 stopped",
    );
    expect(outcomeOf(progressOf({ uploaded: 1 }))).toBe("1 file uploaded");
    expect(notUploadedOf(over)).toBe("1 failed · 2 left out");
    expect(announcementOf(over)).toBe(`${outcomeOf(over)}, ${notUploadedOf(over)}`);
    expect(announcementOf(progressOf({ total: 1, failed: 1 }))).toBe("1 failed");
    expect(outcomeOf(progressOf({ stopped: 0 }))).toBe("Stopped");
    expect(outcomeOf(progressOf({}))).toBe("Nothing to upload");
  });

  it("name the files of each reason, and count those beyond", () => {
    const names = Array.from({ length: 50 }, (_, index) => `${index}.jpg`);

    const reasons = reasonsOf(
      progressOf({
        failures: [
          { why: "Full.", again: true, count: 1050, names },
          { why: "Empty.", again: false, count: 1, names: ["a.jpg"] },
        ],
        leftOut: { count: 1, names: ["notes.txt"] },
      }),
    );

    expect(reasons).toEqual([
      { why: "Full.", names, more: "and 1,000 more" },
      { why: "Empty.", names: ["a.jpg"], more: null },
      { why: "Lar doesn't take files of this kind.", names: ["notes.txt"], more: null },
    ]);
    expect(reasonsOf(progressOf({ uploaded: 1 }))).toEqual([]);
  });
});
