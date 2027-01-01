import { expect, it } from "vitest";

import { NO_RELOAD, afterChange, askedAgain, isUnsteady } from "./reloads";
import type { Reloads } from "./reloads";

const times = (count: number, from: Reloads = NO_RELOAD): Reloads =>
  Array.from({ length: count }).reduce<Reloads>((last) => afterChange(last, "film"), from);

it("loads a changed film anew once by itself, and no more however often it changes", () => {
  expect([0, 1, 2, 3, 9].map((count) => times(count).round)).toEqual([0, 1, 1, 1, 1]);
  expect([0, 1, 2, 9].map((count) => isUnsteady(times(count), "film"))).toEqual([
    false,
    false,
    true,
    true,
  ]);
});

it("loads it again each time the person asks, and by itself once after that", () => {
  const asked = askedAgain(times(2), "film");

  expect(asked.round).toBe(2);
  expect(isUnsteady(asked, "film")).toBe(false);
  expect(times(1, asked).round).toBe(3);
  expect(times(2, asked).round).toBe(3);
  expect(isUnsteady(times(2, asked), "film")).toBe(true);
});

it("leaves a film that is steady to its own way of trying again", () => {
  const once = times(1);

  expect(askedAgain(once, "film")).toBe(once);
  expect(askedAgain(NO_RELOAD, "film")).toBe(NO_RELOAD);
});

it("holds nothing against another film, which still gets a round of its own", () => {
  const other = afterChange(times(2), "other");

  expect(isUnsteady(times(2), "other")).toBe(false);
  expect(isUnsteady(other, "other")).toBe(false);
  expect(other.round).toBe(2);
});
