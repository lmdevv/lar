import { expect, it } from "vitest";

import { START, heardAt, heardPlaying, isAtEnd, sentTo } from "./spot";

const later = heardAt(START, 42);

it("follows the player from the start on", () => {
  expect(START.position).toBe(0);
  expect(heardAt(heardAt(START, 0), 0.5).position).toBe(0.5);
  expect(later).toEqual({ position: 42, isWanted: true, isSent: false });
});

it("is no start that a film loaded anew says before it goes there", () => {
  const sent = sentTo(later);

  for (const first of [0, 0.5]) expect(heardAt(sent, first)).toBe(sent);

  // A film that comes again before the last one got there goes to the same place.
  expect(heardAt(sentTo(heardAt(sent, 0)), 0).position).toBe(42);
  expect(heardAt(sent, 41.8)).toEqual({ ...later, position: 41.8 });
});

it("is the start once the person goes back there", () => {
  const there = heardAt(sentTo(later), 42);

  expect(heardAt(there, 0).position).toBe(0);
  // Nor is a place that near to the start waited for.
  expect(heardAt(sentTo(heardAt(START, 0.5)), 0).position).toBe(0);
});

it("plays on or stands still as the person had it, until the player is where it was sent", () => {
  const paused = heardPlaying(later, false);

  expect([later, paused].map(({ isWanted }) => isWanted)).toEqual([true, false]);
  expect(heardPlaying(sentTo(later), false).isWanted).toBe(true);
  expect(heardPlaying(sentTo(paused), false).isWanted).toBe(false);
  expect(heardPlaying(sentTo(paused), true).isWanted).toBe(true);
  expect(heardPlaying(heardAt(sentTo(later), 42), false).isWanted).toBe(false);
});

it("is the end where the player stops, which may be a little before it", () => {
  for (const position of [60, 59.96]) expect(isAtEnd(position, 60)).toBe(true);

  for (const position of [0, 59.5]) expect(isAtEnd(position, 60)).toBe(false);

  // It still loads.
  expect(isAtEnd(0, 0)).toBe(false);
});
