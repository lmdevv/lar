import { describe, expect, it } from "vitest";

import { playWindow } from "./player-helpers";

const songs = (count: number) => Array.from({ length: count }, (_, index) => `t${String(index)}`);

describe("playWindow", () => {
  it("leaves a list one command takes as it is", () => {
    const trackIds = songs(2000);

    expect(playWindow(trackIds, 1999)).toEqual({ trackIds, index: 1999 });
  });

  it.each([0, 700, 2000, 2039])("keeps song %i of a longer list as the one to start", (index) => {
    const trackIds = songs(2040);
    const played = playWindow(trackIds, index);

    expect(played.trackIds).toHaveLength(2000);
    expect(played.trackIds[played.index ?? -1]).toBe(trackIds[index]);
  });
});
