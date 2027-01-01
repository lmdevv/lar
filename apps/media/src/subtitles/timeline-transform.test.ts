import { assert as fcAssert, integer as fcInteger, property as fcProperty } from "fast-check";
import { assert, describe, it } from "vitest";

import {
  applyAssTransform,
  applyWebVttTransform,
  formatAssTimestampMs,
  formatWebVttTimestampMs,
  isNonDialogueSdhCue,
  parseAssDialogueIntervals,
  parseAssTimestampMs,
  parseWebVttCueIntervals,
  parseWebVttTimestampMs,
} from "./timeline-transform.ts";

const SAMPLE_VTT = [
  "WEBVTT - Title",
  "X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000",
  "",
  "NOTE",
  "00:00:01.000 --> 00:00:02.000 comment must never be rewritten",
  "",
  "STYLE",
  "::cue { color: white; }",
  "",
  "cue-1",
  "00:00:01.000 --> 00:00:03.500 align:start position:10%",
  "First <00:00:02.000>line",
  "",
  "00:10.000 --> 00:12.500",
  "Short timestamp line",
  "",
].join("\r\n");

const SAMPLE_ASS = [
  "[Script Info]",
  "ScriptType: v4.00+",
  "PlayResX: 1920",
  "PlayResY: 1080",
  "",
  "[V4+ Styles]",
  "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
  "Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,10,1",
  "",
  "[Events]",
  "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  "Comment: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Leave comments untouched",
  "Dialogue: 0,0:00:01.00,0:00:03.50,Default,,0,0,0,,{\\pos(20,20)}Hello, world!",
  "Dialogue: 0,0:00:10.00,0:00:12.00,Default,,0,0,0,,Second, with, commas",
  "",
].join("\n");

describe("WebVTT timeline transforms", () => {
  it("returns byte-identical output for undefined or identity transforms", () => {
    assert.strictEqual(applyWebVttTransform(SAMPLE_VTT, undefined), SAMPLE_VTT);
    assert.strictEqual(applyWebVttTransform(SAMPLE_VTT, { offsetMs: 0 }), SAMPLE_VTT);
    assert.strictEqual(applyWebVttTransform(SAMPLE_VTT, { offsetMs: 0, rateScale: 1 }), SAMPLE_VTT);
  });

  it("retimes cues and inline timestamps while preserving headers, comments, styles, settings, and CRLF", () => {
    const transformed = applyWebVttTransform(SAMPLE_VTT, { offsetMs: 500, rateScale: 1.05 });

    // Preserves CRLF, X-TIMESTAMP-MAP, NOTE, STYLE, cue identifier, and cue settings.
    assert.include(
      transformed,
      "WEBVTT - Title\r\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000\r\n",
    );
    assert.include(
      transformed,
      "NOTE\r\n00:00:01.000 --> 00:00:02.000 comment must never be rewritten\r\n",
    );
    assert.include(transformed, "STYLE\r\n::cue { color: white; }\r\n");
    // 1000 * 1.05 + 500 = 1550; 3500 * 1.05 + 500 = 4175; inline 2000 * 1.05 + 500 = 2600
    assert.include(
      transformed,
      "cue-1\r\n00:00:01.550 --> 00:00:04.175 align:start position:10%\r\nFirst <00:00:02.600>line\r\n",
    );
    // 10000 * 1.05 + 500 = 11000; 12500 * 1.05 + 500 = 13625
    assert.include(transformed, "00:00:11.000 --> 00:00:13.625\r\nShort timestamp line\r\n");
  });

  it("clamps negative shifted WebVTT timestamps to 00:00:00.000", () => {
    const transformed = applyWebVttTransform(SAMPLE_VTT, { offsetMs: -5_000 });

    assert.include(transformed, "00:00:00.000 --> 00:00:00.000 align:start position:10%");
    assert.include(transformed, "First <00:00:00.000>line");
    assert.include(transformed, "00:00:05.000 --> 00:00:07.500");
  });

  it("extracts WebVTT cue intervals while skipping NOTE and STYLE blocks", () => {
    assert.deepStrictEqual(parseWebVttCueIntervals(SAMPLE_VTT), [
      { startMs: 1_000, endMs: 3_500 },
      { startMs: 10_000, endMs: 12_500 },
    ]);
  });

  it("accepts optional whitespace around WebVTT cue arrows per W3C WebVTT 4.3", () => {
    const compactVtt = [
      "WEBVTT",
      "",
      "00:00:01.000-->00:00:03.500",
      "No spaces around arrow",
      "",
      "00:00:05.000--> 00:00:07.000 align:center",
      "One space after arrow",
      "",
    ].join("\n");

    assert.deepStrictEqual(parseWebVttCueIntervals(compactVtt), [
      { startMs: 1_000, endMs: 3_500 },
      { startMs: 5_000, endMs: 7_000 },
    ]);

    const shifted = applyWebVttTransform(compactVtt, { offsetMs: 1_500 });

    assert.include(shifted, "00:00:02.500-->00:00:05.000\nNo spaces around arrow");
    assert.include(shifted, "00:00:06.500--> 00:00:08.500 align:center\nOne space after arrow");
  });

  it("filters non-dialogue SDH cues during interval parsing while preserving them when transforming", () => {
    assert.isTrue(isNonDialogueSdhCue("[music]"));
    assert.isTrue(isNonDialogueSdhCue("(laughter)"));
    assert.isTrue(isNonDialogueSdhCue("♪ Singing softly ♪"));
    assert.isTrue(isNonDialogueSdhCue("<i>[dramatic music playing]</i>"));
    assert.isFalse(isNonDialogueSdhCue("(whispering) We have to go."));
    assert.isFalse(isNonDialogueSdhCue("♪ Music ♪\nReal dialogue line"));

    const sdhVtt = [
      "WEBVTT",
      "",
      "00:00:01.000 --> 00:00:03.000",
      "[dramatic music]",
      "",
      "00:00:04.000 --> 00:00:06.000",
      "(whispering) We have to go.",
      "",
      "00:00:07.000 --> 00:00:09.000",
      "(laughter)",
      "",
      "00:00:10.000 --> 00:00:12.000",
      "♪ La la la ♪",
      "",
      "00:00:14.000 --> 00:00:16.000",
      "Actual spoken line",
      "",
    ].join("\n");

    assert.deepStrictEqual(parseWebVttCueIntervals(sdhVtt, { excludeNonDialogue: true }), [
      { startMs: 4_000, endMs: 6_000 },
      { startMs: 14_000, endMs: 16_000 },
    ]);

    // Applying a transform keeps all SDH cues intact.
    const transformed = applyWebVttTransform(sdhVtt, { offsetMs: 1_000 });

    assert.include(transformed, "00:00:02.000 --> 00:00:04.000\n[dramatic music]");
    assert.include(transformed, "00:00:08.000 --> 00:00:10.000\n(laughter)");
    assert.include(transformed, "00:00:11.000 --> 00:00:13.000\n♪ La la la ♪");
  });

  it("round-trips WebVTT timestamp formatting across arbitrary non-negative milliseconds", () => {
    fcAssert(
      fcProperty(fcInteger({ min: 0, max: 359_999_999 }), (ms) => {
        assert.strictEqual(parseWebVttTimestampMs(formatWebVttTimestampMs(ms)), ms);
      }),
    );
  });
});

describe("ASS timeline transforms", () => {
  it("returns byte-identical output for undefined or identity transforms", () => {
    assert.strictEqual(applyAssTransform(SAMPLE_ASS, undefined), SAMPLE_ASS);
    assert.strictEqual(applyAssTransform(SAMPLE_ASS, { offsetMs: 0, rateScale: 1 }), SAMPLE_ASS);
  });

  it("retimes Dialogue events while preserving styles, comments, override tags, and text commas", () => {
    const transformed = applyAssTransform(SAMPLE_ASS, { offsetMs: 500, rateScale: 1.05 });

    assert.include(transformed, "Style: Default,Arial,48");
    assert.include(
      transformed,
      "Comment: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Leave comments untouched",
    );
    // 1000 * 1.05 + 500 = 1550 -> 0:00:01.55; 3500 * 1.05 + 500 = 4175 -> 0:00:04.18
    assert.include(
      transformed,
      "Dialogue: 0,0:00:01.55,0:00:04.18,Default,,0,0,0,,{\\pos(20,20)}Hello, world!",
    );
    // 10000 * 1.05 + 500 = 11000 -> 0:00:11.00; 12000 * 1.05 + 500 = 13100 -> 0:00:13.10
    assert.include(
      transformed,
      "Dialogue: 0,0:00:11.00,0:00:13.10,Default,,0,0,0,,Second, with, commas",
    );
  });

  it("scales relative to originMs when a container has a non-zero start clock", () => {
    const shiftedToContainer = [
      "[Script Info]",
      "ScriptType: v4.00+",
      "",
      "[Events]",
      "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
      // Relative 2.00s..4.00s on a 10.00s container clock => 12.00s..14.00s
      "Dialogue: 0,0:00:12.00,0:00:14.00,Default,,0,0,0,,Cue",
    ].join("\n");

    // Relative 2000 * 1.05 + 500 = 2600 => +10000 origin = 12600 (0:00:12.60)
    // Relative 4000 * 1.05 + 500 = 4700 => +10000 origin = 14700 (0:00:14.70)
    const transformed = applyAssTransform(
      shiftedToContainer,
      { offsetMs: 500, rateScale: 1.05 },
      10_000,
    );

    assert.include(transformed, "Dialogue: 0,0:00:12.60,0:00:14.70,Default,,0,0,0,,Cue");
  });

  it("clamps negative shifted ASS timestamps to 0:00:00.00", () => {
    const transformed = applyAssTransform(SAMPLE_ASS, { offsetMs: -5_000 });

    assert.include(
      transformed,
      "Dialogue: 0,0:00:00.00,0:00:00.00,Default,,0,0,0,,{\\pos(20,20)}Hello, world!",
    );
    assert.include(
      transformed,
      "Dialogue: 0,0:00:05.00,0:00:07.00,Default,,0,0,0,,Second, with, commas",
    );
  });

  it("extracts ASS Dialogue intervals and ignores Comment lines and overflowing timestamps", () => {
    const withCorrupt = [
      SAMPLE_ASS,
      "Dialogue: 0,999999999999:00:00.00,999999999999:00:02.00,Default,,0,0,0,,Corrupt",
      "",
    ].join("\n");

    assert.isUndefined(parseAssTimestampMs("999999999999:00:00.00"));
    assert.deepStrictEqual(parseAssDialogueIntervals(withCorrupt), [
      { startMs: 1_000, endMs: 3_500 },
      { startMs: 10_000, endMs: 12_000 },
    ]);
  });

  it("round-trips ASS centisecond timestamp formatting", () => {
    fcAssert(
      fcProperty(fcInteger({ min: 0, max: 35_999_999 }), (centis) => {
        const ms = centis * 10;

        assert.strictEqual(parseAssTimestampMs(formatAssTimestampMs(ms)), ms);
      }),
    );
  });
});
