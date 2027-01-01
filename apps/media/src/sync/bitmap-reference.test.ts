import { describe, expect, it } from "vitest";

import { bitmapPacketsToLines, parseCompactBitmapPackets } from "./bitmap-reference.ts";

describe("bitmap subtitle reference extraction", () => {
  it("coalesces multi-segment Blu-ray PGS display sets and pairs clear packets", () => {
    const packets = parseCompactBitmapPackets(
      [
        "pts_time=10.000000|duration_time=N/A|size=22",
        "pts_time=10.000000|duration_time=N/A|size=13",
        "pts_time=10.000000|duration_time=N/A|size=1310",
        "pts_time=10.015000|duration_time=N/A|size=3",
        "pts_time=12.400000|duration_time=N/A|size=14",
        "pts_time=12.400000|duration_time=N/A|size=13",
        "pts_time=12.400000|duration_time=N/A|size=3",
        "pts_time=15.000000|duration_time=N/A|size=900",
        "pts_time=17.500000|duration_time=N/A|size=30",
      ].join("\n"),
    );

    expect(bitmapPacketsToLines(packets, 0, "hdmv_pgs_subtitle")).toEqual([
      { startMs: 10_000, endMs: 12_400 },
      { startMs: 15_000, endMs: 17_500 },
    ]);
  });

  it("ignores bogus UINT32_MAX VobSub packet durations and keeps every independent SPU cue", () => {
    const packets = parseCompactBitmapPackets(
      [
        "pts_time=2.000000|duration_time=4294967.295000|size=34",
        "pts_time=7.000000|duration_time=4294967.295000|size=40",
        "pts_time=12.000000|duration_time=N/A|size=48",
      ].join("\n"),
    );

    expect(bitmapPacketsToLines(packets, 0, "dvd_subtitle")).toEqual([
      { startMs: 2000, endMs: 4500 },
      { startMs: 7000, endMs: 9500 },
      { startMs: 12_000, endMs: 14_500 },
    ]);
  });
});
