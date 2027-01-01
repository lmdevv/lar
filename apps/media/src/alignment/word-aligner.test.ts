import { LyricBody } from "@lar-media/contracts/models/music";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { alignCuesToIntervals, bitmapPacketsToIntervals } from "./reference-align.ts";
import { type WebVttCue, parseWebVtt, serializeWebVtt } from "./webvtt.ts";
import {
  type TranscriptWord,
  alignCuesToWords,
  alignLyricsToWords,
  stripNonSpeechForMatching,
} from "./word-aligner.ts";

const makeCue = (
  startMs: number,
  endMs: number,
  payload: string,
  settings = "",
  id: string | null = null,
): WebVttCue => ({ id, startMs, endMs, settings, payload });

const makeSpoken = (
  sentence: string,
  startMs: number,
  wordDurationMs = 350,
  gapMs = 50,
): ReadonlyArray<TranscriptWord> =>
  sentence.split(/\s+/u).map((text, idx) => {
    const start = startMs + idx * (wordDurationMs + gapMs);

    return { text, startMs: start, endMs: start + wordDurationMs };
  });

describe("WebVTT parse and serialize", () => {
  it("preserves preamble, cue IDs, cue settings, markup, and SDH annotations", () => {
    const input = [
      "WEBVTT",
      "",
      "NOTE preserved comment",
      "",
      "cue-1",
      "00:00:01.250 --> 00:00:03.500 align:start position:10%",
      "JOHN: <i>[sighs] Hello there!</i>",
      "",
      "00:00:04.000 --> 00:00:06.000",
      "♪ Soft piano music ♪",
      "",
    ].join("\n");

    const parsed = parseWebVtt(input);

    expect(parsed.preamble).toEqual(["WEBVTT", "NOTE preserved comment"]);
    expect(parsed.cues).toHaveLength(2);
    expect(parsed.cues[0]).toEqual({
      id: "cue-1",
      startMs: 1250,
      endMs: 3500,
      settings: "align:start position:10%",
      payload: "JOHN: <i>[sighs] Hello there!</i>",
    });

    expect(serializeWebVtt(parsed)).toBe(input);
  });
});

describe("word-aligner cue alignment", () => {
  it("corrects uniformly drifted cues to exact spoken word timestamps", () => {
    const cues = [
      makeCue(1000, 3000, "Welcome back to the station tonight"),
      makeCue(4000, 6200, "The weather looks clear across the valley"),
      makeCue(7500, 9800, "Prepare the engines for departure now"),
    ];

    // Real audio starts +5200 ms later than the downloaded subtitle.
    const transcript: ReadonlyArray<TranscriptWord> = [
      ...makeSpoken("Welcome back to the station tonight", 6200),
      ...makeSpoken("The weather looks clear across the valley", 9200),
      ...makeSpoken("Prepare the engines for departure now", 12_700),
    ];

    const result = alignCuesToWords(cues, transcript);

    expect(result.aligned).toBe(true);

    if (!result.aligned) return;

    expect(result.matchedWordRatio).toBeGreaterThan(0.95);
    expect(result.cues[0]?.startMs).toBe(6200);
    expect(result.cues[1]?.startMs).toBe(9200);
    expect(result.cues[2]?.startMs).toBe(12_700);
    expect(result.cues.map((c) => c.payload)).toEqual(cues.map((c) => c.payload));
  });

  it("handles a mid-movie cut/split where the second half jumps by +15 seconds", () => {
    const cues = [
      makeCue(1000, 3000, "First act begins at dawn"),
      makeCue(3500, 5500, "Everyone gathers by the harbor"),
      makeCue(6000, 8000, "Second act after the cut"),
      makeCue(8500, 10_500, "The ship sails into deep water"),
    ];

    const transcript: ReadonlyArray<TranscriptWord> = [
      ...makeSpoken("First act begins at dawn", 1000),
      ...makeSpoken("Everyone gathers by the harbor", 3500),
      // Extra 15-second commercial/extended scene inserted in the actual file:
      ...makeSpoken("Unrelated extended scene dialogue that was cut from broadcast", 10_000),
      ...makeSpoken("Second act after the cut", 21_000),
      ...makeSpoken("The ship sails into deep water", 23_500),
    ];

    const result = alignCuesToWords(cues, transcript);

    expect(result.aligned).toBe(true);

    if (!result.aligned) return;

    expect(result.cues[0]?.startMs).toBe(1000);
    expect(result.cues[1]?.startMs).toBe(3500);
    expect(result.cues[2]?.startMs).toBe(21_000);
    expect(result.cues[3]?.startMs).toBe(23_500);
  });

  it("aligns paraphrased and noisy ASR words with fuzzy matching and filler tolerance", () => {
    const cues = [
      makeCue(0, 2500, "We're walking toward the colourful harbour"),
      makeCue(3000, 5500, "Don't forget to bring your umbrella tomorrow"),
    ];

    const transcript: ReadonlyArray<TranscriptWord> = [
      ...makeSpoken("um were walkin toward the colorful harbor", 4000),
      ...makeSpoken("dont forget bring uh your umbrella tomorow", 8500),
    ];

    const result = alignCuesToWords(cues, transcript);

    expect(result.aligned).toBe(true);

    if (!result.aligned) return;

    expect(result.matchedWordRatio).toBeGreaterThan(0.7);
    expect(result.cues[0]?.startMs).toBeGreaterThanOrEqual(4000);
    expect(result.cues[0]?.startMs).toBeLessThanOrEqual(4500);
    expect(result.cues[1]?.startMs).toBe(8500);
  });

  it("strips SDH tags for matching while preserving them verbatim and interpolating SDH-only cues", () => {
    expect(stripNonSpeechForMatching("DR. SMITH: <i>[sighs loudly] ♪ Hello!</i>").trim()).toBe(
      "Hello!",
    );

    const cues = [
      makeCue(1000, 3000, "JOHN: [panting] Open the blast doors"),
      makeCue(3500, 5000, "[dramatic orchestral music]"),
      makeCue(6000, 8000, "SARAH: <i>(whispering)</i> We made it through"),
    ];

    const transcript: ReadonlyArray<TranscriptWord> = [
      ...makeSpoken("Open the blast doors", 11_000),
      ...makeSpoken("We made it through", 16_000),
    ];

    const result = alignCuesToWords(cues, transcript);

    expect(result.aligned).toBe(true);

    if (!result.aligned) return;

    expect(result.cues[0]?.payload).toBe("JOHN: [panting] Open the blast doors");
    expect(result.cues[1]?.payload).toBe("[dramatic orchestral music]");
    expect(result.cues[2]?.payload).toBe("SARAH: <i>(whispering)</i> We made it through");

    expect(result.cues[0]?.startMs).toBe(11_000);
    expect(result.cues[2]?.startMs).toBe(16_000);
    // SDH-only middle cue is interpolated monotonically between cues 0 and 2.
    expect(result.cues[1]?.startMs).toBeGreaterThanOrEqual(result.cues[0]?.endMs ?? 0);
    expect(result.cues[1]?.endMs).toBeLessThanOrEqual(result.cues[2]?.startMs ?? 0);
  });

  it("rejects translated subtitles or wrong audio tracks via the matchedWordRatio confidence gate", () => {
    const englishCues = [
      makeCue(1000, 3000, "Good morning everyone how are you doing today"),
      makeCue(4000, 6500, "We should leave before the storm reaches the coast"),
      makeCue(7000, 9500, "Please remember to lock all doors behind you"),
    ];

    const frenchTranscript: ReadonlyArray<TranscriptWord> = [
      ...makeSpoken("Bonjour tout le monde comment allez vous aujourd hui", 1000),
      ...makeSpoken("Nous devons partir avant que la tempete n arrive", 4000),
      ...makeSpoken("Veuillez penser a fermer toutes les portes", 7000),
    ];

    const result = alignCuesToWords(englishCues, frenchTranscript);

    expect(result.aligned).toBe(false);

    if (result.aligned) return;

    expect(result.reason).toBe("low-confidence");
    expect(result.matchedWordRatio).toBeLessThan(0.2);
    expect(result.cues).toEqual(englishCues);
  });

  it("clamps non-monotonic or negative noisy ASR timestamps into strictly ordered cues", () => {
    const cues = [
      makeCue(1000, 2000, "Alpha beta"),
      makeCue(2500, 3500, "Gamma delta"),
      makeCue(4000, 5000, "Epsilon zeta"),
    ];

    const noisyTranscript: ReadonlyArray<TranscriptWord> = [
      { text: "Alpha", startMs: -200, endMs: 300 },
      { text: "beta", startMs: 100, endMs: 500 },
      { text: "Gamma", startMs: 450, endMs: 900 },
      { text: "delta", startMs: 300, endMs: 400 }, // out-of-order backwards timestamp!
      { text: "Epsilon", startMs: 1200, endMs: 1600 },
      { text: "zeta", startMs: 1500, endMs: 1900 },
    ];

    const result = alignCuesToWords(cues, noisyTranscript);

    expect(result.aligned).toBe(true);

    if (!result.aligned) return;

    for (let i = 0; i < result.cues.length; i += 1) {
      const cue = result.cues[i];
      const prev = result.cues[i - 1];

      expect(cue?.startMs).toBeGreaterThanOrEqual(0);
      expect(cue?.endMs).toBeGreaterThanOrEqual(cue?.startMs ?? 0);

      if (prev !== undefined && cue !== undefined) {
        expect(cue.startMs).toBeGreaterThanOrEqual(prev.startMs);
        expect(prev.endMs).toBeLessThanOrEqual(cue.startMs);
      }
    }
  });

  it("handles feature-length transcripts via unique-bigram anchor partitioning and banded DP", () => {
    // 1,650 words -> 1650 * 1650 = 2.72M > FULL_DP_CELL_LIMIT (2.5M), exercising the anchor+banded path.
    const cueCount = 330;
    const cues: Array<WebVttCue> = [];
    const transcript: Array<TranscriptWord> = [];

    for (let i = 0; i < cueCount; i += 1) {
      const text = `Line${String(i)} alpha${String(i)} bravo${String(i)} charlie${String(i)} end${String(i)}`;
      const origStart = i * 3000;
      cues.push(makeCue(origStart, origStart + 2200, text));

      // Shift second half by +20 seconds after a mid-movie cut.
      const shift = i >= 165 ? 20_000 : 2500;
      transcript.push(...makeSpoken(text, origStart + shift, 300, 40));
    }

    const result = alignCuesToWords(cues, transcript);

    expect(result.aligned).toBe(true);

    if (!result.aligned) return;

    expect(result.matchedWordRatio).toBeGreaterThan(0.95);
    expect(result.cues[0]?.startMs).toBe(2500);
    expect(result.cues[164]?.startMs).toBe(164 * 3000 + 2500);
    expect(result.cues[165]?.startMs).toBe(165 * 3000 + 20_000);
    expect(result.cues[329]?.startMs).toBe(329 * 3000 + 20_000);
  });

  it("aligns non-space-delimited Japanese and Chinese subtitles across differing tokenizer boundaries", () => {
    const jpCues = [
      makeCue(0, 2000, "こんにちは世界"),
      makeCue(2500, 5000, "今日はいい天気ですね"),
    ];

    const jpTranscript: ReadonlyArray<TranscriptWord> = [
      { text: "こんにちは", startMs: 5000, endMs: 6000 },
      { text: "世界", startMs: 6000, endMs: 6600 },
      { text: "今日", startMs: 8000, endMs: 8600 },
      { text: "はいい", startMs: 8600, endMs: 9200 },
      { text: "天気", startMs: 9200, endMs: 9800 },
      { text: "ですね", startMs: 9800, endMs: 10_400 },
    ];

    const jpResult = alignCuesToWords(jpCues, jpTranscript);
    expect(jpResult.aligned).toBe(true);

    if (jpResult.aligned) {
      expect(jpResult.matchedWordRatio).toBe(1);
      expect(jpResult.cues[0]?.startMs).toBe(5000);
      expect(jpResult.cues[0]?.endMs).toBe(6600);
      expect(jpResult.cues[1]?.startMs).toBe(8000);
      expect(jpResult.cues[1]?.endMs).toBe(10_400);
    }

    const zhCues = [makeCue(0, 2000, "你好世界"), makeCue(2500, 5000, "我们准备出发了")];

    const zhTranscript: ReadonlyArray<TranscriptWord> = [
      { text: "你好", startMs: 4200, endMs: 4800 },
      { text: "世界", startMs: 4800, endMs: 5400 },
      { text: "我们", startMs: 7000, endMs: 7600 },
      { text: "准备出发", startMs: 7600, endMs: 8800 },
      { text: "了", startMs: 8800, endMs: 9100 },
    ];

    const zhResult = alignCuesToWords(zhCues, zhTranscript);
    expect(zhResult.aligned).toBe(true);

    if (zhResult.aligned) {
      expect(zhResult.matchedWordRatio).toBe(1);
      expect(zhResult.cues[0]?.startMs).toBe(4200);
      expect(zhResult.cues[1]?.startMs).toBe(7000);
    }
  });

  it("finishes a 4k x 16k unanchored mismatch quickly within bounded DP cells", () => {
    const cues: Array<WebVttCue> = [];

    for (let i = 0; i < 800; i += 1) {
      cues.push(
        makeCue(
          i * 2000,
          i * 2000 + 1500,
          `apple${String(i)} banana${String(i)} cherry${String(i)} dragon${String(i)} elder${String(i)}`,
        ),
      );
    }

    const transcript: Array<TranscriptWord> = [];

    for (let j = 0; j < 16_000; j += 1) {
      transcript.push({
        text: `zyxwvut${String(j)}`,
        startMs: j * 300,
        endMs: j * 300 + 250,
      });
    }

    const started = performance.now();
    const result = alignCuesToWords(cues, transcript);
    const elapsedMs = performance.now() - started;

    expect(result.aligned).toBe(false);
    expect(elapsedMs).toBeLessThan(2500);
  });

  it("recovers a 400-word shifted 2,000-word transcript with fuzzy ASR breaking exact bigrams", () => {
    // 400 cues * 5 words = 2,000 target words and 2,000 transcript words:
    // transcript has a 400-word recap at the start; target has 400 words of trailing credits.
    // Every other aligned word has a 1-char ASR typo so exact unique bigrams are absent.
    const cues: Array<WebVttCue> = [];
    const transcript: Array<TranscriptWord> = [];

    // 400-word recap at start of audio (80 * 5 = 400 words)
    for (let r = 0; r < 400; r += 1) {
      transcript.push({
        text: `recapword${String(r)}`,
        startMs: r * 200,
        endMs: r * 200 + 150,
      });
    }

    // 320 shared dialogue cues (1,600 words)
    for (let i = 0; i < 320; i += 1) {
      const idx = String(i).padStart(3, "0");

      const targetWords = [
        `station${idx}`,
        `morning${idx}`,
        `journey${idx}`,
        `harbour${idx}`,
        `captain${idx}`,
      ];

      // Corrupt every odd word by 1 character (still >= 0.72 similarity) to break all exact bigrams.
      const fuzzyWords = [
        `station${idx}`,
        `mornin${idx}`,
        `journey${idx}`,
        `harbor${idx}`,
        `captain${idx}`,
      ];

      const origStart = i * 2500;
      cues.push(makeCue(origStart, origStart + 2000, targetWords.join(" ")));

      const actualStart = 100_000 + i * 2500;

      for (let w = 0; w < fuzzyWords.length; w += 1) {
        transcript.push({
          text: fuzzyWords[w] ?? "",
          startMs: actualStart + w * 300,
          endMs: actualStart + w * 300 + 250,
        });
      }
    }

    // 80 trailing credit cues (400 words) so tLen === rLen === 2,000
    for (let c = 0; c < 80; c += 1) {
      const origStart = (320 + c) * 2500;

      cues.push(
        makeCue(
          origStart,
          origStart + 2000,
          `creditA${String(c)} creditB${String(c)} creditC${String(c)} creditD${String(c)} creditE${String(c)}`,
        ),
      );
    }

    const result = alignCuesToWords(cues, transcript);

    expect(result.aligned).toBe(true);

    if (!result.aligned) return;

    expect(result.matchedWordRatio).toBeGreaterThan(0.65);
    expect(result.cues[0]?.startMs).toBe(100_000);
    expect(result.cues[160]?.startMs).toBe(100_000 + 160 * 2500);
  });

  it("never collapses cues to zero duration under negative shifts or colliding timestamps", () => {
    const cues = [
      makeCue(1000, 1500, "[intro music]"),
      makeCue(1600, 2100, "[wind blowing]"),
      makeCue(10_000, 12_000, "First spoken cue here"),
      makeCue(12_100, 13_000, "Second spoken cue here"),
    ];

    // Shift is roughly -9800 ms, clamping both leading SDH cues to t = 0 and colliding cues 2 and 3.
    const transcript: ReadonlyArray<TranscriptWord> = [
      { text: "First", startMs: 200, endMs: 250 },
      { text: "spoken", startMs: 250, endMs: 300 },
      { text: "cue", startMs: 300, endMs: 350 },
      { text: "here", startMs: 350, endMs: 400 },
      { text: "Second", startMs: 200, endMs: 260 },
      { text: "spoken", startMs: 260, endMs: 320 },
      { text: "cue", startMs: 320, endMs: 380 },
      { text: "here", startMs: 380, endMs: 440 },
    ];

    const result = alignCuesToWords(cues, transcript);
    expect(result.aligned).toBe(true);

    if (!result.aligned) return;

    for (let i = 0; i < result.cues.length; i += 1) {
      const cue = result.cues[i];
      const prev = result.cues[i - 1];

      expect(cue).toBeDefined();

      if (cue === undefined) continue;
      expect(cue.endMs - cue.startMs).toBeGreaterThanOrEqual(100);

      if (prev !== undefined) {
        expect(prev.endMs).toBeLessThanOrEqual(cue.startMs);
      }
    }
  });

  it("drops 80 leading recap cues shifted before t = 0 without pushing spoken cue 80 forward", () => {
    const cues: Array<WebVttCue> = [];
    const transcript: Array<TranscriptWord> = [];

    // 80 leading recap cues (0..199.5 s) absent from the audio, followed by 320 spoken cues
    // originally starting at 200 s that actually start at 5000 ms in the audio.
    for (let i = 0; i < 80; i += 1) {
      const origStart = i * 2500;
      cues.push(
        makeCue(
          origStart,
          origStart + 2000,
          `Recap${String(i)} summary${String(i)} scene${String(i)}`,
        ),
      );
    }

    for (let i = 0; i < 320; i += 1) {
      const idx = String(i).padStart(3, "0");
      const text = `Station${idx} morning${idx} journey${idx} harbour${idx} captain${idx}`;
      const origStart = (80 + i) * 2500;
      cues.push(makeCue(origStart, origStart + 2000, text));

      const actualStart = 5000 + i * 2500;
      transcript.push(...makeSpoken(text, actualStart, 300, 40));
    }

    const result = alignCuesToWords(cues, transcript);
    expect(result.aligned).toBe(true);

    if (!result.aligned) return;

    const firstSpoken = result.cues.find((c) => c.payload.startsWith("Station000"));
    expect(firstSpoken?.startMs).toBe(5000);
  });

  it("drops 30 leading pre-roll music cues so the first real spoken cue stays at 1000..2000 ms", () => {
    const cues: Array<WebVttCue> = [];

    for (let i = 0; i < 30; i += 1) {
      const origStart = i * 1000;
      cues.push(makeCue(origStart, origStart + 800, `[music note ${String(i)}]`));
    }

    cues.push(makeCue(31_000, 32_000, "First spoken line today"));
    cues.push(makeCue(34_000, 35_000, "Second spoken line now"));

    const transcript: ReadonlyArray<TranscriptWord> = [
      { text: "First", startMs: 1000, endMs: 1200 },
      { text: "spoken", startMs: 1250, endMs: 1500 },
      { text: "line", startMs: 1550, endMs: 1750 },
      { text: "today", startMs: 1800, endMs: 2000 },
      { text: "Second", startMs: 4000, endMs: 4200 },
      { text: "spoken", startMs: 4250, endMs: 4500 },
      { text: "line", startMs: 4550, endMs: 4750 },
      { text: "now", startMs: 4800, endMs: 5000 },
    ];

    const result = alignCuesToWords(cues, transcript);
    expect(result.aligned).toBe(true);

    if (!result.aligned) return;

    const firstReal = result.cues.find((c) => c.payload === "First spoken line today");
    const secondReal = result.cues.find((c) => c.payload === "Second spoken line now");
    expect(firstReal?.startMs).toBe(1000);
    expect(firstReal?.endMs).toBe(2000);
    expect(secondReal?.startMs).toBe(4000);
    expect(secondReal?.endMs).toBe(5000);
    expect(result.medianOffsetMs).toBe(-30_000);
  });

  it("computes medianOffsetMs from paired kept cues (-30000) when 10 leading pre-roll [music] cues are dropped", () => {
    const cues: Array<WebVttCue> = [];

    for (let i = 0; i < 10; i += 1) {
      const origStart = i * 1000;
      cues.push(makeCue(origStart, origStart + 800, `[music ${String(i)}]`));
    }

    cues.push(makeCue(31_000, 32_000, "First spoken line today"));
    cues.push(makeCue(34_000, 35_000, "Second spoken line now"));

    const transcript: ReadonlyArray<TranscriptWord> = [
      { text: "First", startMs: 1000, endMs: 1200 },
      { text: "spoken", startMs: 1250, endMs: 1500 },
      { text: "line", startMs: 1550, endMs: 1750 },
      { text: "today", startMs: 1800, endMs: 2000 },
      { text: "Second", startMs: 4000, endMs: 4200 },
      { text: "spoken", startMs: 4250, endMs: 4500 },
      { text: "line", startMs: 4550, endMs: 4750 },
      { text: "now", startMs: 4800, endMs: 5000 },
    ];

    const result = alignCuesToWords(cues, transcript);
    expect(result.aligned).toBe(true);

    if (!result.aligned) return;

    expect(result.cues).toHaveLength(2);
    expect(result.medianOffsetMs).toBe(-30_000);
  });

  it("preserves simultaneous positioned sign and dialogue WebVTT cues without truncating either", () => {
    const cues = [
      makeCue(1000, 3000, "Opening scene begins now"),
      makeCue(10_000, 13_000, "[SIGN: RESTRICTED AREA]", "line:10%"),
      makeCue(10_000, 13_000, "Welcome back to the station", "line:90%"),
      makeCue(15_000, 17_000, "Move quickly toward the exit"),
    ];

    const transcript: ReadonlyArray<TranscriptWord> = [
      { text: "Opening", startMs: 6000, endMs: 6400 },
      { text: "scene", startMs: 6500, endMs: 7000 },
      { text: "begins", startMs: 7100, endMs: 7500 },
      { text: "now", startMs: 7600, endMs: 8000 },
      { text: "Welcome", startMs: 15_000, endMs: 15_500 },
      { text: "back", startMs: 15_600, endMs: 16_000 },
      { text: "to", startMs: 16_100, endMs: 16_500 },
      { text: "the", startMs: 16_600, endMs: 17_000 },
      { text: "station", startMs: 17_100, endMs: 18_000 },
      { text: "Move", startMs: 20_000, endMs: 20_400 },
      { text: "quickly", startMs: 20_500, endMs: 21_000 },
      { text: "toward", startMs: 21_100, endMs: 21_500 },
      { text: "the", startMs: 21_600, endMs: 21_700 },
      { text: "exit", startMs: 21_800, endMs: 22_000 },
    ];

    const result = alignCuesToWords(cues, transcript);
    expect(result.aligned).toBe(true);

    if (!result.aligned) return;

    const sign = result.cues.find((c) => c.settings === "line:10%");
    const dialogue = result.cues.find((c) => c.settings === "line:90%");
    expect(sign?.startMs).toBe(15_000);
    expect(sign?.endMs).toBe(18_000);
    expect(dialogue?.startMs).toBe(15_000);
    expect(dialogue?.endMs).toBe(18_000);
  });
});

describe("word-aligner lyric alignment", () => {
  it("promotes plain (unsynced) lyrics into schema-valid word-synced LyricBody.Synced with LyricWord[]", () => {
    const plain = LyricBody.cases.Plain.make({
      text: "Midnight rain on empty streets\nWe keep driving through the dark\nUntil the morning light appears",
    });

    const transcript: ReadonlyArray<TranscriptWord> = [
      ...makeSpoken("Midnight rain on empty streets", 12_000, 380, 60),
      ...makeSpoken("We keep driving through the dark", 16_500, 360, 50),
      ...makeSpoken("Until the morning light appears", 21_200, 400, 70),
    ];

    const result = alignLyricsToWords(plain, transcript, { durationMs: 40_000 });

    expect(result.aligned).toBe(true);

    if (!result.aligned) return;

    expect(result.matchedWordRatio).toBe(1);
    expect(Schema.is(LyricBody)(result.body)).toBe(true);
    expect(LyricBody.guards.Synced(result.body)).toBe(true);

    if (!LyricBody.guards.Synced(result.body)) return;

    const { lines } = result.body;
    expect(lines).toHaveLength(3);
    expect(lines[0].startMs).toBe(12_000);
    expect(lines[1]?.startMs).toBe(16_500);
    expect(lines[2]?.startMs).toBe(21_200);

    for (const line of lines) {
      expect(line.words).not.toBeNull();

      if (line.words === null) continue;
      // Exact surface text preserved with spacing.
      expect(line.words.map((w) => w.text).join("")).toBe(line.text);

      for (let i = 0; i < line.words.length; i += 1) {
        const word = line.words[i];
        const prev = line.words[i - 1];

        expect(word?.startMs).toBeGreaterThanOrEqual(line.startMs);

        if (line.endMs !== null) expect(word?.startMs).toBeLessThanOrEqual(line.endMs);

        if (prev !== undefined && word !== undefined) {
          expect(word.startMs).toBeGreaterThanOrEqual(prev.startMs);
        }
      }
    }
  });

  it("repairs drifted synced lyrics while preserving voice tags and adding word timings", () => {
    const drifted = LyricBody.cases.Synced.make({
      lines: [
        { text: "Hold on to the signal", startMs: 1000, endMs: 3000, words: null, voice: "v1" },
        { text: "Hear the echo fade away", startMs: 4000, endMs: 6500, words: null, voice: "v2" },
      ],
    });

    const transcript: ReadonlyArray<TranscriptWord> = [
      ...makeSpoken("Hold on to the signal", 9000, 320, 40),
      ...makeSpoken("Hear the echo fade away", 13_400, 320, 40),
    ];

    const result = alignLyricsToWords(drifted, transcript, { durationMs: 30_000 });

    expect(result.aligned).toBe(true);

    if (!result.aligned || !LyricBody.guards.Synced(result.body)) return;

    expect(result.body.lines[0].startMs).toBe(9000);
    expect(result.body.lines[0].voice).toBe("v1");
    expect(result.body.lines[0].words?.length).toBe(5);
    expect(result.body.lines[1]?.startMs).toBe(13_400);
    expect(result.body.lines[1]?.voice).toBe("v2");
    expect(result.body.lines[1]?.words?.length).toBe(5);
  });

  it("refuses to corrupt plain lyrics when transcript does not match", () => {
    const plain = LyricBody.cases.Plain.make({
      text: "Stars are falling from the silver sky\nWaiting for the tide to turn",
    });

    const unrelated = makeSpoken(
      "completely different spoken podcast episode about baking bread",
      5000,
    );

    const result = alignLyricsToWords(plain, unrelated, { durationMs: 60_000 });

    expect(result.aligned).toBe(false);
    expect(result.body).toEqual(plain);
  });

  it("aligns Japanese and Chinese plain and synced lyrics into word-timed karaoke lines", () => {
    const jpPlain = LyricBody.cases.Plain.make({
      text: "桜の花が咲く\n春の風が吹く",
    });

    const jpTranscript: ReadonlyArray<TranscriptWord> = [
      { text: "桜の", startMs: 3000, endMs: 3800 },
      { text: "花が咲く", startMs: 3800, endMs: 5400 },
      { text: "春の", startMs: 7000, endMs: 7800 },
      { text: "風が吹く", startMs: 7800, endMs: 9400 },
    ];

    const jpResult = alignLyricsToWords(jpPlain, jpTranscript, { durationMs: 20_000 });
    expect(jpResult.aligned).toBe(true);

    if (jpResult.aligned && LyricBody.guards.Synced(jpResult.body)) {
      expect(jpResult.body.lines).toHaveLength(2);
      expect(jpResult.body.lines[0].startMs).toBe(3000);
      expect(jpResult.body.lines[0].words?.map((w) => w.text).join("")).toBe("桜の花が咲く");
      expect(jpResult.body.lines[1]?.startMs).toBe(7000);
      expect(jpResult.body.lines[1]?.words?.map((w) => w.text).join("")).toBe("春の風が吹く");
    }

    const zhSynced = LyricBody.cases.Synced.make({
      lines: [
        { text: "月光照在窗前", startMs: 500, endMs: 2000, words: null, voice: null },
        { text: "晚风轻轻吹过", startMs: 2500, endMs: 4000, words: null, voice: null },
      ],
    });

    const zhTranscript: ReadonlyArray<TranscriptWord> = [
      { text: "月光", startMs: 6000, endMs: 6800 },
      { text: "照在窗前", startMs: 6800, endMs: 8400 },
      { text: "晚风", startMs: 10_000, endMs: 10_800 },
      { text: "轻轻吹过", startMs: 10_800, endMs: 12_400 },
    ];

    const zhResult = alignLyricsToWords(zhSynced, zhTranscript, { durationMs: 20_000 });
    expect(zhResult.aligned).toBe(true);

    if (zhResult.aligned && LyricBody.guards.Synced(zhResult.body)) {
      expect(zhResult.body.lines[0].startMs).toBe(6000);
      expect(zhResult.body.lines[0].words?.map((w) => w.text).join("")).toBe("月光照在窗前");
      expect(zhResult.body.lines[1]?.startMs).toBe(10_000);
      expect(zhResult.body.lines[1]?.words?.map((w) => w.text).join("")).toBe("晚风轻轻吹过");
    }
  });

  it("skips bracketed structural section headers without synthesizing fake timestamps", () => {
    const plain = LyricBody.cases.Plain.make({
      text: "[Verse 1]\nMidnight rain on empty streets\n[Chorus]\nUntil the morning light appears",
    });

    const transcript: ReadonlyArray<TranscriptWord> = [
      ...makeSpoken("Midnight rain on empty streets", 5000, 300, 40),
      ...makeSpoken("Until the morning light appears", 11_000, 300, 40),
    ];

    const result = alignLyricsToWords(plain, transcript, { durationMs: 30_000 });
    expect(result.aligned).toBe(true);

    if (!result.aligned || !LyricBody.guards.Synced(result.body)) return;

    expect(result.body.lines.map((l) => l.text)).toEqual([
      "Midnight rain on empty streets",
      "Until the morning light appears",
    ]);
    expect(result.body.lines[0].startMs).toBe(5000);
    expect(result.body.lines[1]?.startMs).toBe(11_000);
  });
});

describe("reference-align interval overlap fallback", () => {
  it("recovers a +4.5 second constant shift against reference speech intervals", () => {
    const refIntervals = [
      { startMs: 5500, endMs: 7500 },
      { startMs: 9500, endMs: 12_000 },
      { startMs: 15_500, endMs: 18_200 },
      { startMs: 22_000, endMs: 24_500 },
    ];

    // Downloaded subtitles are 4500 ms early.
    const cues = refIntervals.map((ref, idx) =>
      makeCue(ref.startMs - 4500, ref.endMs - 4500, `Line ${String(idx + 1)}`),
    );

    const result = alignCuesToIntervals(cues, refIntervals);

    expect(result.aligned).toBe(true);

    if (!result.aligned) return;

    expect(Math.abs(result.offsetMs - 4500)).toBeLessThanOrEqual(25);
    expect(result.scale).toBe(1);
    expect(result.overlapRatio).toBeGreaterThan(0.95);
    expect(Math.abs((result.cues[0]?.startMs ?? 0) - 5500)).toBeLessThanOrEqual(25);
  });

  it("recovers PAL/NTSC framerate drift (25 fps subtitle vs 23.976 fps video)", () => {
    const scale = 25 / 23.976;
    const baseStarts = [60_000, 180_000, 360_000, 600_000, 900_000, 1_200_000];

    const refIntervals = baseStarts.map((start) => ({
      startMs: Math.round(start * scale),
      endMs: Math.round((start + 2200) * scale),
    }));

    const cues = baseStarts.map((start, idx) =>
      makeCue(start, start + 2200, `Dialogue ${String(idx + 1)}`),
    );

    const result = alignCuesToIntervals(cues, refIntervals);

    expect(result.aligned).toBe(true);

    if (!result.aligned) return;

    expect(Math.abs(result.scale - scale)).toBeLessThan(0.001);
    expect(result.overlapRatio).toBeGreaterThan(0.95);
  });

  it("rejects unrelated intervals with low-overlap", () => {
    const cues = [
      makeCue(1000, 2000, "One"),
      makeCue(200_000, 201_000, "Two"),
      makeCue(400_000, 401_000, "Three"),
    ];

    const refIntervals = [{ startMs: 1000, endMs: 1200 }];
    const result = alignCuesToIntervals(cues, refIntervals);

    expect(result.aligned).toBe(false);

    if (result.aligned) return;

    expect(result.reason).toBe("low-overlap");
    expect(result.cues).toEqual(cues);
  });

  it("pairs Blu-ray PGS display and clear packets accurately and subtracts container startSeconds", () => {
    const intervals = bitmapPacketsToIntervals(
      [
        { ptsSeconds: 15.0, durationSeconds: null, sizeBytes: 1850 },
        { ptsSeconds: 17.4, durationSeconds: null, sizeBytes: 22 },
        { ptsSeconds: 20.5, durationSeconds: null, sizeBytes: 2100 },
        { ptsSeconds: 24.1, durationSeconds: null, sizeBytes: 20 },
      ],
      10.0,
      "hdmv_pgs_subtitle",
    );

    expect(intervals).toEqual([
      { startMs: 5000, endMs: 7400 },
      { startMs: 10_500, endMs: 14_100 },
    ]);
  });

  it("coalesces Blu-ray .m2ts sub-frame PGS display-set segment packets before display/clear classification", () => {
    const intervals = bitmapPacketsToIntervals(
      [
        // Display set 1: PCS, WDS, PDS, ODS, END separated by 11 microseconds
        { ptsSeconds: 1.441667, durationSeconds: null, sizeBytes: 22 },
        { ptsSeconds: 1.441678, durationSeconds: null, sizeBytes: 13 },
        { ptsSeconds: 1.441689, durationSeconds: null, sizeBytes: 15 },
        { ptsSeconds: 1.4417, durationSeconds: null, sizeBytes: 110 },
        { ptsSeconds: 1.441711, durationSeconds: null, sizeBytes: 3 },
        // Clear set 1: PCS, END
        { ptsSeconds: 3.941667, durationSeconds: null, sizeBytes: 14 },
        { ptsSeconds: 3.941678, durationSeconds: null, sizeBytes: 3 },
        // Display set 2
        { ptsSeconds: 6.441667, durationSeconds: null, sizeBytes: 22 },
        { ptsSeconds: 6.441678, durationSeconds: null, sizeBytes: 13 },
        { ptsSeconds: 6.441689, durationSeconds: null, sizeBytes: 15 },
        { ptsSeconds: 6.4417, durationSeconds: null, sizeBytes: 110 },
        { ptsSeconds: 6.441711, durationSeconds: null, sizeBytes: 3 },
        // Clear set 2
        { ptsSeconds: 8.641667, durationSeconds: null, sizeBytes: 14 },
        { ptsSeconds: 8.641678, durationSeconds: null, sizeBytes: 3 },
      ],
      1.441667,
      "hdmv_pgs_subtitle",
    );

    expect(intervals).toEqual([
      { startMs: 0, endMs: 2500 },
      { startMs: 5000, endMs: 7200 },
    ]);
  });

  it("preserves small dvd_subtitle (VobSub) packets without duration_time instead of treating them as PGS clears", () => {
    const intervals = bitmapPacketsToIntervals(
      [
        { ptsSeconds: 2.0, durationSeconds: null, sizeBytes: 1200 },
        { ptsSeconds: 6.0, durationSeconds: null, sizeBytes: 48 },
        { ptsSeconds: 10.0, durationSeconds: null, sizeBytes: 950 },
      ],
      0,
      "dvd_subtitle",
    );

    expect(intervals).toEqual([
      { startMs: 2000, endMs: 4500 },
      { startMs: 6000, endMs: 8500 },
      { startMs: 10_000, endMs: 12_500 },
    ]);
  });

  it("computes exact overlap for unsorted and overlapping WebVTT cues while preserving legitimate overlaps", () => {
    const refIntervals = [
      { startMs: 6000, endMs: 8000 },
      { startMs: 10_000, endMs: 12_500 },
      { startMs: 16_000, endMs: 18_000 },
    ];

    // Unsorted order + duplicate overlapping cue at the same time range, shifted -5000 ms early.
    const cues = [
      makeCue(11_000, 13_000, "Third line"),
      makeCue(1000, 3000, "First line speaker A"),
      makeCue(1200, 2800, "First line speaker B (overlapping)"),
      makeCue(5000, 7500, "Second line"),
    ];

    const result = alignCuesToIntervals(cues, refIntervals);
    expect(result.aligned).toBe(true);

    if (!result.aligned) return;

    expect(Math.abs(result.offsetMs - 5000)).toBeLessThanOrEqual(25);
    expect(result.overlapRatio).toBeGreaterThan(0.95);

    const speakerA = result.cues.find((c) => c.payload === "First line speaker A");
    const speakerB = result.cues.find((c) => c.payload === "First line speaker B (overlapping)");
    expect(speakerA?.endMs ?? 0).toBeGreaterThanOrEqual(7975);
    expect(speakerB?.endMs ?? 0).toBeGreaterThanOrEqual(7775);

    for (let i = 0; i < result.cues.length; i += 1) {
      const cue = result.cues[i];
      const prev = result.cues[i - 1];

      if (cue === undefined) continue;
      expect(cue.endMs - cue.startMs).toBeGreaterThanOrEqual(100);

      if (prev !== undefined) expect(cue.startMs).toBeGreaterThanOrEqual(prev.startMs);
    }
  });

  it("preserves simultaneous positioned sign and dialogue cues in alignCuesToIntervals", () => {
    const refIntervals = [
      { startMs: 6000, endMs: 8000 },
      { startMs: 15_000, endMs: 18_000 },
      { startMs: 21_000, endMs: 23_000 },
    ];

    const cues = [
      makeCue(1000, 3000, "Opening line"),
      makeCue(10_000, 13_000, "SIGN: STATION NORTH", "line:10%"),
      makeCue(10_000, 13_000, "Welcome back to the station", "line:90%"),
      makeCue(16_000, 18_000, "Closing line"),
    ];

    const result = alignCuesToIntervals(cues, refIntervals);
    expect(result.aligned).toBe(true);

    if (!result.aligned) return;

    const sign = result.cues.find((c) => c.settings === "line:10%");
    const dialogue = result.cues.find((c) => c.settings === "line:90%");
    expect(sign?.startMs).toBe(15_000);
    expect(sign?.endMs).toBe(18_000);
    expect(dialogue?.startMs).toBe(15_000);
    expect(dialogue?.endMs).toBe(18_000);
  });

  it("never emits zero-duration cues on negative shifts in alignCuesToIntervals", () => {
    const refIntervals = [
      { startMs: 50, endMs: 1200 },
      { startMs: 3000, endMs: 5000 },
      { startMs: 8000, endMs: 10_000 },
    ];

    // Shifted +5000 ms late, plus two pre-roll cues that shift completely before t = 0.
    const cues = [
      makeCue(500, 1500, "Pre-roll one"),
      makeCue(2000, 3000, "Pre-roll two"),
      makeCue(5050, 6200, "First real cue"),
      makeCue(5060, 6100, "Overlapping first cue"),
      makeCue(8000, 10_000, "Second real cue"),
      makeCue(13_000, 15_000, "Third real cue"),
    ];

    const result = alignCuesToIntervals(cues, refIntervals);
    expect(result.aligned).toBe(true);

    if (!result.aligned) return;

    expect(result.cues.map((c) => c.payload)).toEqual([
      "First real cue",
      "Overlapping first cue",
      "Second real cue",
      "Third real cue",
    ]);

    for (let i = 0; i < result.cues.length; i += 1) {
      const cue = result.cues[i];
      const prev = result.cues[i - 1];

      if (cue === undefined) continue;
      expect(cue.startMs).toBeGreaterThanOrEqual(0);
      expect(cue.endMs - cue.startMs).toBeGreaterThanOrEqual(100);

      if (prev !== undefined) expect(cue.startMs).toBeGreaterThanOrEqual(prev.startMs);
    }
  });

  it("rejects dense unrelated intervals whose peak does not stand above off-offset background", () => {
    // Wall-to-wall dense dialogue covering ~80% of 10 minutes with different rhythms.
    const cues: Array<WebVttCue> = [];
    const refs: Array<{ startMs: number; endMs: number }> = [];

    for (let t = 0; t < 600_000; t += 1000) {
      cues.push(makeCue(t, t + 800, `Line ${String(t)}`));
    }

    for (let t = 0; t < 600_000; t += 1300) {
      refs.push({ startMs: t, endMs: t + 1050 });
    }

    const result = alignCuesToIntervals(cues, refs);
    expect(result.aligned).toBe(false);
  });
});
