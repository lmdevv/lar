import { asEpisodeId, asMediaFileId, asTitleId } from "@lar-media/movies-core/catalog";
import { describe, expect, it } from "vitest";

import { decideSessionRestart } from "./playback-recovery";
import { titleRoute, watchRoute } from "./routes";

describe("TV Movies routes", () => {
  it("builds title detail and watch routes with optional episode, version, and restart params", () => {
    const titleId = asTitleId("t_1");
    const episodeId = asEpisodeId("ep_2");
    const mediaFileId = asMediaFileId("mf_3");

    expect(titleRoute(titleId)).toBe("/title/t_1");
    expect(watchRoute({ titleId })).toBe("/watch/t_1");
    expect(watchRoute({ titleId, episodeId, mediaFileId, fromStart: true })).toBe(
      "/watch/t_1?episodeId=ep_2&mediaFileId=mf_3&fromStart=1",
    );
  });

  it("bounds consecutive automatic session restarts to MAX_RECOVERIES", () => {
    expect(decideSessionRestart(0, 3)).toEqual({ kind: "restart", nextCount: 1 });
    expect(decideSessionRestart(2, 3)).toEqual({ kind: "restart", nextCount: 3 });
    expect(decideSessionRestart(3, 3)).toEqual({ kind: "exhausted" });
    expect(decideSessionRestart(4, 3)).toEqual({ kind: "exhausted" });
  });
});
