/**
 * Reads the cues of a WebVTT track, and writes a track again with a timing map applied. Only the
 * times change: a cue keeps its words, styles, and settings, sound descriptions included, and the
 * track it came from stays as it is.
 */
import { retimed, timingPieceAt } from "@lar-media/contracts/timing";
import type { TimingMap, TimingPiece } from "@lar-media/contracts/timing";

import type { Line } from "./timing-fit.ts";

const STAMP = /(?:(\d{1,4}):)?(\d\d):(\d\d)\.(\d{3})/u;

const TIMING =
  /^((?:\d{1,4}:)?\d\d:\d\d\.\d{3})[ \t]+-->[ \t]+((?:\d{1,4}:)?\d\d:\d\d\.\d{3})(.*)$/u;

const msOf = (stamp: string): number => {
  const [, hours = "0", minutes = "0", seconds = "0", millis = "0"] = STAMP.exec(stamp) ?? [];

  return ((Number(hours) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000 + Number(millis);
};

const two = (value: number): string => String(value).padStart(2, "0");

const stampOf = (ms: number): string => {
  const seconds = Math.floor(ms / 1000);

  return `${two(Math.floor(seconds / 3600))}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}.${String(ms % 1000).padStart(3, "0")}`;
};

interface Cue {
  readonly startMs: number;
  readonly endMs: number;
  /** What stands above the timing line: the cue's identifier, if it has one. */
  readonly before: ReadonlyArray<string>;
  /** What follows the times on their line. */
  readonly settings: string;
  readonly text: ReadonlyArray<string>;
}

const NON_CUE_HEADER = /^(?:NOTE|STYLE|REGION)(?:[ \t]|$)/u;

const WEBVTT_HEADER = /^\uFEFF?WEBVTT(?:[ \t]|$)/u;

/** A track's cues, and the blocks that are none: its header, styles, regions, and notes. */
const blocksOf = (vtt: string) => {
  const cues: Array<Cue> = [];
  const others: Array<string> = [];

  for (const block of vtt.replaceAll(/\r\n?/gu, "\n").split(/\n{2,}/u)) {
    const lines = block.split("\n");
    const firstLine = lines[0] ?? "";

    if (NON_CUE_HEADER.test(firstLine)) {
      others.push(block);
      continue;
    }

    if (WEBVTT_HEADER.test(firstLine)) {
      const [, start, end, settings = ""] = TIMING.exec(lines[1] ?? "") ?? [];

      if (start !== undefined && end !== undefined) {
        others.push(firstLine);
        cues.push({
          startMs: msOf(start),
          endMs: msOf(end),
          before: [],
          settings,
          text: lines.slice(2),
        });
      } else {
        others.push(block);
      }

      continue;
    }

    const at = lines.slice(0, 2).findIndex((line) => TIMING.test(line));
    const [, start, end, settings = ""] = TIMING.exec(lines[at] ?? "") ?? [];

    if (start !== undefined && end !== undefined) {
      cues.push({
        startMs: msOf(start),
        endMs: msOf(end),
        before: lines.slice(0, at),
        settings,
        text: lines.slice(at + 1),
      });
    } else if (block.trim() !== "") others.push(block);
  }

  return { cues, others };
};

/**
 * Removes every balanced `open...close` span in strict O(n) time without regex backtracking, so
 * pathological inputs with thousands of unclosed brackets never stall the event loop.
 */
const stripPaired = (input: string, open: string, close: string): string => {
  if (!input.includes(open)) return input;

  const lastClose = input.lastIndexOf(close);

  if (lastClose === -1) return input;

  let out = "";
  let cursor = 0;

  while (cursor < input.length) {
    const start = input.indexOf(open, cursor);

    if (start === -1 || start >= lastClose) {
      out += input.slice(cursor);
      break;
    }

    const end = input.indexOf(close, start + open.length);

    if (end === -1) {
      out += input.slice(cursor);
      break;
    }

    out += input.slice(cursor, start);
    cursor = end + close.length;
  }

  return out;
};

/** How long a voice takes over one written character, and over the shortest line, at most. */
const LETTER_MS = 80;

const SHORTEST_MS = 800;

/** Scripts that write a syllable or a word with one character, which takes longer to say. */
const DENSE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/gu;

const DENSE_LETTERS = 3;

/** Until when `text`, shown from `startMs` to `endMs`, is likely being said. */
export const spokenUntil = (startMs: number, endMs: number, text: string): number => {
  const letters = text.length + (DENSE_LETTERS - 1) * (text.match(DENSE)?.length ?? 0);

  return Math.min(endMs, startMs + Math.max(SHORTEST_MS, letters * LETTER_MS));
};

/** A cue's spoken words: without markup, sound descriptions, songs, and the speaker's name. */
const spokenOf = (text: ReadonlyArray<string>): string => {
  let cleaned = text.join("\n");

  cleaned = stripPaired(cleaned, "<", ">");
  cleaned = stripPaired(cleaned, "{\\", "}");
  cleaned = stripPaired(cleaned, "[", "]");
  cleaned = stripPaired(cleaned, "(", ")");
  cleaned = stripPaired(cleaned, "（", "）");

  return cleaned
    .split("\n")
    .filter((line) => !/[♪♫#]/u.test(line))
    .map((line) => line.replace(/^[\s-]*\p{Lu}[\p{Lu}\d .']+:/u, "").replace(/^[\s-]+/u, ""))
    .join(" ")
    .trim();
};

/** When the lines of dialogue in `vtt` are likely spoken, in the track's own time. */
export const dialogueOf = (vtt: string): ReadonlyArray<Line> =>
  blocksOf(vtt).cues.flatMap(({ startMs, endMs, text }) => {
    const spoken = spokenOf(text);

    return /[\p{L}\p{N}]/u.test(spoken)
      ? [{ startMs, endMs: spokenUntil(startMs, endMs, spoken) }]
      : [];
  });

/** `text` with the times inside a cue, which reveal it word by word, moved with the cue. */
const wordsRetimed = (piece: TimingPiece | undefined, text: string): string =>
  text.replaceAll(
    /<((?:\d{1,4}:)?\d\d:\d\d\.\d{3})>/gu,
    (_, stamp: string) => `<${stampOf(retimed(piece, msOf(stamp)))}>`,
  );

/**
 * `vtt` with `map` applied to every cue, in the order they are then shown. A cue keeps the piece it
 * starts in to its end, so none is cut by a change of piece. One that ends before the file begins
 * is left out, as it belongs to footage the file does not have.
 */
export const retimedVtt = (vtt: string, map: TimingMap): string => {
  const { cues, others } = blocksOf(vtt);

  const moved = cues
    .flatMap((cue) => {
      const piece = timingPieceAt(map, cue.startMs);
      const startMs = retimed(piece, cue.startMs);
      const endMs = retimed(piece, cue.endMs);

      return endMs > startMs ? [{ ...cue, piece, startMs, endMs }] : [];
    })
    .toSorted((a, b) => a.startMs - b.startMs)
    .map(({ before, startMs, endMs, settings, text, piece }) =>
      [
        ...before,
        `${stampOf(startMs)} --> ${stampOf(endMs)}${settings}`,
        ...text.map((line) => wordsRetimed(piece, line)),
      ].join("\n"),
    );

  return `${[...others, ...moved].map((block) => block.trimEnd()).join("\n\n")}\n`;
};

const ASS_EVENT_LINE =
  /^((?:Dialogue|Comment):[^,]*,)\s*(\d+):(\d\d):(\d\d)\.(\d\d),\s*(\d+):(\d\d):(\d\d)\.(\d\d),(.*)$/u;

const assStamp = (ms: number): string => {
  const hundredths = Math.round(ms / 10);
  const seconds = Math.floor(hundredths / 100);

  return `${String(Math.floor(seconds / 3600))}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}.${two(hundredths % 100)}`;
};

/**
 * An ASS script with `map` applied to every event. The input script's times are offset by
 * `sourceOriginMs` relative to the subtitle's own timeline, and output times are shifted by
 * `outputShiftMs` (defaulting to `sourceOriginMs`) onto the video's timeline. Events that end at
 * or before 0 after retiming are dropped, matching `retimedVtt`.
 */
export const retimedAss = (
  script: string,
  map: TimingMap,
  sourceOriginMs: number,
  outputShiftMs: number = sourceOriginMs,
): string => {
  const eol = script.includes("\r\n") ? "\r\n" : "\n";
  const lines = script.split(/\r\n|\n/u);
  const kept: Array<string> = [];

  for (const line of lines) {
    const match = ASS_EVENT_LINE.exec(line);

    if (match === null) {
      kept.push(line);
      continue;
    }

    const head = match[1] ?? "";
    const tail = match[10] ?? "";

    const at = (first: number): number =>
      ((Number(match[first] ?? 0) * 60 + Number(match[first + 1] ?? 0)) * 60 +
        Number(match[first + 2] ?? 0)) *
        1000 +
      Number(match[first + 3] ?? 0) * 10 -
      sourceOriginMs;

    const rawStart = at(2);
    const rawEnd = at(6);
    const piece = timingPieceAt(map, rawStart);

    const shifted = (ms: number): number =>
      (piece === undefined ? ms : Math.round(ms * piece.rate + piece.offsetMs)) + outputShiftMs;

    const outStart = Math.max(0, shifted(rawStart));
    const outEnd = shifted(rawEnd);

    if (Math.round(outEnd / 10) <= Math.round(outStart / 10)) continue;

    kept.push(`${head}${assStamp(outStart)},${assStamp(outEnd)},${tail}`);
  }

  return kept.join(eol);
};
