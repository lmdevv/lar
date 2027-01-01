import { describe, expect, it } from "vitest";

import { dialogueOf, retimedAss, retimedVtt } from "./subtitle-text.ts";

const TRACK = `WEBVTT

STYLE
::cue { color: yellow }

NOTE made for another release

intro
00:01.000 --> 00:03.000 align:start position:10%
<i>Hello</i>
- There you are

00:00:10.500 --> 00:00:12.000
[door creaks]

00:00:20.000 --> 00:00:24.000
MR. SMITH: <00:00:20.500>Run <00:00:21.000>now

01:00:00.000 --> 01:00:02.000
♪ La la la ♪

01:00:10.000 --> 01:00:12.000
Goodbye
`;

describe("reading a track's dialogue", () => {
  it("counts only spoken words, for as long as they take to say", () => {
    expect(dialogueOf(TRACK)).toEqual([
      { startMs: 1000, endMs: 2520 },
      { startMs: 20_000, endMs: 20_800 },
      { startMs: 3_610_000, endMs: 3_610_800 },
    ]);
  });
});

describe("timing a track", () => {
  it("moves every cue, sound descriptions and word times included, and keeps the rest", () => {
    const moved = retimedVtt(TRACK, [
      { fromMs: 0, rate: 1, offsetMs: 2000 },
      { fromMs: 3_600_000, rate: 1, offsetMs: 65_000 },
    ]);

    expect(moved).toBe(`WEBVTT

STYLE
::cue { color: yellow }

NOTE made for another release

intro
00:00:03.000 --> 00:00:05.000 align:start position:10%
<i>Hello</i>
- There you are

00:00:12.500 --> 00:00:14.000
[door creaks]

00:00:22.000 --> 00:00:26.000
MR. SMITH: <00:00:22.500>Run <00:00:23.000>now

01:01:05.000 --> 01:01:07.000
♪ La la la ♪

01:01:15.000 --> 01:01:17.000
Goodbye
`);
  });

  it("changes nothing but the times' form when the map moves nothing", () => {
    const same = retimedVtt(TRACK, [{ fromMs: 0, rate: 1, offsetMs: 0 }]);

    expect(same).toBe(TRACK.replace("00:01.000 --> 00:03.000", "00:00:01.000 --> 00:00:03.000"));
  });

  it("applies a frame rate, and leaves out cues that end up ahead of the film", () => {
    const moved = retimedVtt(TRACK.replaceAll("\n", "\r\n"), [
      { fromMs: 0, rate: 1.04, offsetMs: -4000 },
    ]);

    expect(moved).not.toContain("Hello");
    expect(moved).toContain("00:00:06.920 --> 00:00:08.480\n[door creaks]");
    expect(moved).toContain("01:02:20.000");
  });

  it("times an ASS script on its video's timeline", () => {
    const script = [
      "[Events]",
      "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
      "Dialogue: 0,0:00:11.00,0:00:13.50,Default,,0,0,0,,{\\pos(10,10)}One, two",
      "Comment: 0,1:00:00.00,1:00:01.00,Default,,0,0,0,,Kept",
      "",
    ].join("\n");

    // The video's first picture is at 10 s, so the first line is 1 s into the subtitle.
    const moved = retimedAss(
      script,
      [
        { fromMs: 0, rate: 1, offsetMs: 500 },
        { fromMs: 60_000, rate: 1, offsetMs: -1000 },
      ],
      10_000,
    );

    expect(moved).toContain(
      "Dialogue: 0,0:00:11.50,0:00:14.00,Default,,0,0,0,,{\\pos(10,10)}One, two",
    );
    expect(moved).toContain("Comment: 0,0:59:59.00,1:00:00.00,Default,,0,0,0,,Kept");
  });

  it("drops ASS events shifted before zero and handles negative video start offsets", () => {
    const script = [
      "[Events]",
      "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
      "Dialogue: 0,0:00:00.50,0:00:02.00,Default,,0,0,0,,Pre-roll",
      "Dialogue: 0,0:00:05.00,0:00:07.00,Default,,0,0,0,,Kept line",
      "",
    ].join("\n");

    const moved = retimedAss(script, [{ fromMs: 0, rate: 1, offsetMs: -3000 }], 0, -40);

    expect(moved).not.toContain("Pre-roll");
    expect(moved).toContain("Dialogue: 0,0:00:01.96,0:00:03.96,Default,,0,0,0,,Kept line");

    // Sub-5 ms clipped lines round to equal centisecond timestamps and must also be dropped.
    const clipped = retimedAss(
      [
        "[Events]",
        "Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,Sub-centisecond",
        "Dialogue: 0,0:00:05.00,0:00:07.00,Default,,0,0,0,,Visible",
      ].join("\n"),
      [{ fromMs: 0, rate: 1, offsetMs: -998 }],
      0,
      0,
    );

    expect(clipped).not.toContain("Sub-centisecond");
    expect(clipped).toContain("Visible");
  });

  it("preserves WebVTT NOTE blocks containing timing lines and missing-blank-line headers", () => {
    const commented = [
      "WEBVTT",
      "",
      "NOTE",
      "00:00:01.000 --> 00:00:03.000",
      "Commented-out cue text",
      "",
      "00:00:05.000 --> 00:00:07.000",
      "Real dialogue",
      "",
    ].join("\n");

    expect(dialogueOf(commented)).toEqual([{ startMs: 5000, endMs: 6040 }]);

    const shiftedBack = retimedVtt(commented, [{ fromMs: 0, rate: 1, offsetMs: -4000 }]);

    expect(shiftedBack).toContain("NOTE\n00:00:01.000 --> 00:00:03.000\nCommented-out cue text");
    expect(shiftedBack).toContain("00:00:01.000 --> 00:00:03.000\nReal dialogue");

    const tightHeader = "WEBVTT\n00:00:01.000 --> 00:00:03.000\nFirst line\n";
    const movedTight = retimedVtt(tightHeader, [{ fromMs: 0, rate: 1, offsetMs: 1000 }]);

    expect(movedTight.startsWith("WEBVTT\n\n00:00:02.000 --> 00:00:04.000\nFirst line")).toBe(true);
  });

  it("strips markup in linear time on pathological unclosed-bracket cues", () => {
    for (const ch of ["[", "<", "("]) {
      const vtt = `WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n${ch.repeat(100_000)}Hello\n`;
      const start = performance.now();
      const lines = dialogueOf(vtt);

      expect(performance.now() - start).toBeLessThan(200);
      expect(lines).toHaveLength(1);
    }
  });
});
