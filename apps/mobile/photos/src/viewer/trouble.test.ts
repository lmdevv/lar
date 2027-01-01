import { expect, it } from "vitest";

import { NO_TROUBLE, firstTrouble, troublesAfter } from "./trouble";

const lost = { text: "This photo didn’t load", retry: null };

const full = { text: "The full size didn’t load", retry: null };

it("keeps one part's trouble while another is well, and says the next once it is over", () => {
  const first = troublesAfter(NO_TROUBLE, "picture", lost);

  expect(troublesAfter(first, "full", null)).toBe(first);
  expect(firstTrouble(first)).toBe(lost);

  const both = troublesAfter(first, "full", full);

  expect(firstTrouble(both)).toBe(lost);
  expect(firstTrouble(troublesAfter(both, "picture", null))).toBe(full);
  expect(firstTrouble(troublesAfter(first, "picture", null))).toBeNull();
});
