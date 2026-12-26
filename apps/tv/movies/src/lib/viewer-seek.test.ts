import { expect, it } from "vitest";

import { viewerSeekMs } from "./viewer-seek";

it("goes where the viewer skipped or scrubbed", () => {
  expect(viewerSeekMs({ fromSeconds: 213, positionSeconds: 203 }, null)).toBe(203_000);
  expect(viewerSeekMs({ fromSeconds: 371, positionSeconds: 198 }, null)).toBe(198_000);
});

it("counts a skip from where a loading player is heading", () => {
  expect(viewerSeekMs({ fromSeconds: 213, positionSeconds: 203 }, 203_000)).toBe(193_000);
  expect(viewerSeekMs({ fromSeconds: 0, positionSeconds: 10 }, 203_000)).toBe(213_000);
  expect(viewerSeekMs({ fromSeconds: 0, positionSeconds: -10 }, 5_000)).toBe(0);
});

it("follows a scrub on a loading player to the picked position", () => {
  expect(viewerSeekMs({ fromSeconds: 0, positionSeconds: 120 }, 203_000)).toBe(120_000);
});
