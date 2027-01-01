import { LyricBody, type LyricLine, type LyricWord } from "@lar-media/contracts/models/music";
import { Array as Arr, Result } from "effect";

import { textLines, timedBody } from "../music/lyrics/lyric-body.ts";
import type { WebVttCue } from "./webvtt.ts";

/** One timed spoken word produced by an ASR or forced-alignment endpoint. */
export interface TranscriptWord {
  readonly text: string;
  readonly startMs: number;
  readonly endMs: number;
}

/** Tunable thresholds for cue-level subtitle alignment. */
export interface AlignCuesOptions {
  readonly minMatchedWordRatio?: number;
  readonly minCueDurationMs?: number;
  readonly maxCueDurationMs?: number;
}

/** Outcome of aligning WebVTT cues to timed transcript words. */
export type CueAlignmentResult =
  | {
      readonly aligned: true;
      readonly matchedWordRatio: number;
      readonly matchedWords: number;
      readonly totalWords: number;
      readonly alignedCues: number;
      readonly medianOffsetMs: number;
      readonly cues: ReadonlyArray<WebVttCue>;
    }
  | {
      readonly aligned: false;
      readonly reason: "empty-input" | "low-confidence" | "insufficient-anchors";
      readonly matchedWordRatio: number;
      readonly matchedWords: number;
      readonly totalWords: number;
      readonly cues: ReadonlyArray<WebVttCue>;
    };

/** Tunable thresholds for lyric-level and word-level alignment. */
export interface AlignLyricsOptions {
  readonly minMatchedWordRatio?: number | undefined;
  readonly durationMs?: number | undefined;
}

/** Outcome of aligning plain or synced lyrics to timed transcript words. */
export type LyricAlignmentResult =
  | {
      readonly aligned: true;
      readonly matchedWordRatio: number;
      readonly matchedWords: number;
      readonly totalWords: number;
      readonly alignedLines: number;
      readonly body: LyricBody;
    }
  | {
      readonly aligned: false;
      readonly reason: "empty-input" | "low-confidence" | "non-monotonic";
      readonly matchedWordRatio: number;
      readonly matchedWords: number;
      readonly totalWords: number;
      readonly body: LyricBody;
    };

const DEFAULT_MIN_MATCHED_RATIO = 0.45;

const DEFAULT_MIN_CUE_DURATION_MS = 400;

const DEFAULT_MAX_CUE_DURATION_MS = 12_000;

const MIN_CUE_MS = 100;

const FULL_DP_CELL_LIMIT = 2_500_000;

const MAX_BAND_HALF_WIDTH = 512;

const MAX_DP_CELLS = 2_000_000;

const DIAG_BIN_WIDTH = 32;

const MAX_KEY_OCCURRENCES = 8;

const CONVEX_ARRAY_MAX = 8192;

const TAG_PATTERN = /<[^>]*>/gu;

const SSA_PATTERN = /\{\\[^}]*\}/gu;

const SDH_BRACKETS = /\[[^\]]*\]|\([^)]*\)/gu;

const STRUCTURAL_SECTION_HEADER = /^\s*\[[^\]]{1,64}\]\s*$/u;

const MUSICAL_NOTES = /[♪♫♬♩]+/gu;

const SPEAKER_PREFIX = /^[ \t]*(?:[-–—][ \t]*)?[A-Z][A-Z0-9 .'_-]{0,24}:[ \t]*/gmu;

const NON_KANA_COMBINING_MARKS = /(?![\u3099\u309A])\p{Mn}/gu;

const APOSTROPHES = /['’‘`]/gu;

const WORD_SEPARATORS = /[-–—/\\|]+/gu;

const NON_WORD = /[^\p{L}\p{N}]+/gu;

const CJK_SCRIPT_CHAR =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

const TOKEN_UNIT_PATTERN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]|[^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]+/gu;

const CJK_SURFACE_PIECE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]|[\p{L}\p{N}'’‘`]+|[^\p{L}\p{N}'’‘`]+/gu;

const ENTITIES: ReadonlyMap<string, string> = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
]);

const decodeHtmlEntities = (text: string): string =>
  text.replaceAll(
    /&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/giu,
    (whole, dec?: string, hex?: string, name?: string) => {
      if (dec !== undefined) {
        const code = Number(dec);

        return code <= 0x10_ffff ? String.fromCodePoint(code) : whole;
      }

      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16);

        return code <= 0x10_ffff ? String.fromCodePoint(code) : whole;
      }

      return ENTITIES.get(name?.toLowerCase() ?? "") ?? whole;
    },
  );

/**
 * Removes markup, SDH bracketed/parenthesized annotations, musical notes, and uppercase speaker
 * labels for matching only; callers always preserve the original payload in output.
 */
export const stripNonSpeechForMatching = (text: string): string =>
  decodeHtmlEntities(text.replaceAll(TAG_PATTERN, "").replaceAll(SSA_PATTERN, ""))
    .replaceAll(SDH_BRACKETS, " ")
    .replaceAll(MUSICAL_NOTES, " ")
    .replaceAll(SPEAKER_PREFIX, "");

const ASCII_WORD = /^[A-Za-z0-9]+$/u;

/** Normalizes a single word token (Unicode NFKD, no diacritics/punctuation/apostrophes, lowercase). */
const normalizeWordToken = (raw: string): string => {
  if (ASCII_WORD.test(raw)) return raw.toLowerCase();

  return raw
    .normalize("NFKD")
    .replaceAll(NON_KANA_COMBINING_MARKS, "")
    .normalize("NFC")
    .toLowerCase()
    .replaceAll(APOSTROPHES, "")
    .replaceAll(NON_WORD, "");
};

/**
 * Tokenizes speech text into normalized matching units, splitting non-space-delimited scripts
 * (CJK, Thai, Lao, Khmer, Myanmar) into per-character units so alignment is tokenizer-agnostic.
 */
const tokenizeForMatching = (text: string): ReadonlyArray<string> =>
  stripNonSpeechForMatching(text)
    .replaceAll(WORD_SEPARATORS, " ")
    .split(/\s+/u)
    .flatMap((part) => {
      if (part === "") return [];

      if (ASCII_WORD.test(part)) return [part.toLowerCase()];

      const nfkc = part.normalize("NFKC");

      const units = CJK_SCRIPT_CHAR.test(nfkc)
        ? (nfkc.match(TOKEN_UNIT_PATTERN) ?? [nfkc])
        : [nfkc];

      return units.flatMap((unit) => {
        const normalized = normalizeWordToken(unit);

        return normalized === "" ? [] : [normalized];
      });
    });

let levPrev = new Int32Array(64);

let levCurr = new Int32Array(64);

const withinEditDistanceOne = (a: string, b: string): boolean => {
  const m = a.length;
  const n = b.length;

  if (Math.abs(m - n) > 1) return false;

  let prefix = 0;
  const minLen = Math.min(m, n);

  while (prefix < minLen && a.charCodeAt(prefix) === b.charCodeAt(prefix)) prefix += 1;

  let suffix = 0;

  while (
    suffix < minLen - prefix &&
    a.charCodeAt(m - 1 - suffix) === b.charCodeAt(n - 1 - suffix)
  ) {
    suffix += 1;
  }

  return Math.max(m, n) - prefix - suffix <= 1;
};

const boundedLevenshtein = (a: string, b: string, maxEdits: number): number => {
  const m = a.length;
  const n = b.length;

  if (Math.abs(m - n) > maxEdits) return maxEdits + 1;

  if (maxEdits === 1) return withinEditDistanceOne(a, b) ? 1 : 2;

  if (levPrev.length < n + 1) {
    const size = Math.max(n + 1, levPrev.length * 2);
    levPrev = new Int32Array(size);
    levCurr = new Int32Array(size);
  }

  let prev = levPrev;
  let curr = levCurr;
  const inf = maxEdits + 1;

  for (let j = 0; j <= Math.min(n, maxEdits + 1); j += 1) prev[j] = j;

  for (let i = 1; i <= m; i += 1) {
    const jStart = Math.max(1, i - maxEdits);
    const jEnd = Math.min(n, i + maxEdits);

    curr[jStart - 1] = jStart === 1 ? i : inf;

    if (jEnd < n) prev[jEnd + 1] = inf;

    const ca = a.charCodeAt(i - 1);
    let rowMin = inf;

    for (let j = jStart; j <= jEnd; j += 1) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const del = (prev[j] ?? inf) + 1;
      const ins = (curr[j - 1] ?? inf) + 1;
      const sub = (prev[j - 1] ?? inf) + cost;
      const val = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;
      curr[j] = val;

      if (val < rowMin) rowMin = val;
    }

    if (rowMin > maxEdits) return inf;

    const swap = prev;
    prev = curr;
    curr = swap;
  }

  return prev[n] ?? inf;
};

interface TokenPairScore {
  readonly score: number;
  readonly matched: boolean;
  readonly weight: number;
}

const SCORE_EXACT: TokenPairScore = { score: 6, matched: true, weight: 1 };

const SCORE_FUZZY: TokenPairScore = { score: 3, matched: true, weight: 0.85 };

const SCORE_MISS: TokenPairScore = { score: -3, matched: false, weight: 0 };

const tokenCharMask = (token: string): number => {
  let mask = 0;

  for (let i = 0; i < token.length; i += 1) {
    const code = token.charCodeAt(i);

    if (code >= 97 && code <= 122) {
      mask |= 1 << (code - 97);
    } else if (code >= 48 && code <= 57) {
      mask |= 1 << (26 + ((code - 48) % 5));
    }
  }

  return mask;
};

const popcount32 = (value: number): number => {
  let x = value >>> 0;
  x -= (x >>> 1) & 0x5555_5555;
  x = (x & 0x3333_3333) + ((x >>> 2) & 0x3333_3333);

  return Math.imul((x + (x >>> 4)) & 0x0f0f_0f0f, 0x0101_0101) >>> 24;
};

const buildTokenMasks = (
  tokens: ReadonlyArray<string>,
  start: number,
  len: number,
): Uint32Array => {
  const masks = new Uint32Array(len);

  for (let i = 0; i < len; i += 1) {
    masks[i] = tokenCharMask(tokens[start + i] ?? "");
  }

  return masks;
};

const scoreTokenPair = (
  target: string,
  spoken: string,
  targetMask?: number,
  spokenMask?: number,
): TokenPairScore => {
  if (target === spoken) return SCORE_EXACT;

  const tLen = target.length;
  const sLen = spoken.length;
  const maxLen = tLen >= sLen ? tLen : sLen;
  const minLen = tLen <= sLen ? tLen : sLen;

  if (minLen >= 3 && maxLen >= 4) {
    const maxEdits = Math.floor(maxLen * 0.28 + 1e-9);

    if (maxEdits >= 1 && maxLen - minLen <= maxEdits) {
      if (targetMask !== undefined && spokenMask !== undefined) {
        if (
          popcount32(targetMask & ~spokenMask) > maxEdits ||
          popcount32(spokenMask & ~targetMask) > maxEdits
        ) {
          return SCORE_MISS;
        }
      }

      if (
        maxEdits === 1 &&
        target.charCodeAt(0) !== spoken.charCodeAt(0) &&
        target.charCodeAt(tLen - 1) !== spoken.charCodeAt(sLen - 1)
      ) {
        return SCORE_MISS;
      }

      if (targetMask === undefined || spokenMask === undefined) {
        const maskA = targetMask ?? tokenCharMask(target);
        const maskB = spokenMask ?? tokenCharMask(spoken);

        if (popcount32(maskA & ~maskB) > maxEdits || popcount32(maskB & ~maskA) > maxEdits) {
          return SCORE_MISS;
        }
      }

      const dist = boundedLevenshtein(target, spoken, maxEdits);

      if (dist <= maxEdits && 1 - dist / maxLen >= 0.72) {
        return SCORE_FUZZY;
      }
    }
  }

  return SCORE_MISS;
};

interface TokenMatch {
  readonly transcriptIndex: number;
  readonly weight: number;
}

const DIR_DIAG = 0;

const DIR_UP = 1;

const DIR_LEFT = 2;

const GAP_TARGET = -2;

const GAP_TRANSCRIPT = -1;

const NEG_INF = -1_000_000_000;

/**
 * Exact semi-global Needleman-Wunsch DP for sequences whose product fits in memory.
 * When `freeTranscriptEnds` is true, leading and trailing skips in the transcript cost 0 so
 * intro/outro speech or credits do not distort alignment.
 */
const alignDenseDp = (
  target: ReadonlyArray<string>,
  transcript: ReadonlyArray<string>,
  tStart: number,
  tLen: number,
  rStart: number,
  rLen: number,
  freeTranscriptEnds: boolean,
): ReadonlyArray<TokenMatch | null> => {
  const result: Array<TokenMatch | null> = Array.from({ length: tLen }, () => null);

  if (tLen === 0 || rLen === 0) return result;

  const cols = rLen + 1;
  const trace = new Uint8Array((tLen + 1) * cols);
  const targetMasks = buildTokenMasks(target, tStart, tLen);
  const transcriptMasks = buildTokenMasks(transcript, rStart, rLen);
  let prev = new Int32Array(cols);
  let curr = new Int32Array(cols);

  for (let j = 1; j <= rLen; j += 1) {
    prev[j] = freeTranscriptEnds ? 0 : j * GAP_TRANSCRIPT;
    trace[j] = DIR_LEFT;
  }

  for (let i = 1; i <= tLen; i += 1) {
    const tTok = target[tStart + i - 1] ?? "";
    const tMask = targetMasks[i - 1] ?? 0;
    curr[0] = i * GAP_TARGET;
    trace[i * cols] = DIR_UP;

    for (let j = 1; j <= rLen; j += 1) {
      const rTok = transcript[rStart + j - 1] ?? "";
      const rMask = transcriptMasks[j - 1] ?? 0;
      const diag = (prev[j - 1] ?? NEG_INF) + scoreTokenPair(tTok, rTok, tMask, rMask).score;
      const up = (prev[j] ?? NEG_INF) + GAP_TARGET;
      const left = (curr[j - 1] ?? NEG_INF) + GAP_TRANSCRIPT;

      let best = diag;
      let dir = DIR_DIAG;

      if (up > best) {
        best = up;
        dir = DIR_UP;
      }

      if (left > best) {
        best = left;
        dir = DIR_LEFT;
      }

      curr[j] = best;
      trace[i * cols + j] = dir;
    }

    const swap = prev;
    prev = curr;
    curr = swap;
  }

  let endJ = rLen;

  if (freeTranscriptEnds) {
    let bestScore = prev[rLen] ?? NEG_INF;

    for (let j = 0; j < rLen; j += 1) {
      const score = prev[j] ?? NEG_INF;

      if (score > bestScore) {
        bestScore = score;
        endJ = j;
      }
    }
  }

  let i = tLen;
  let j = endJ;

  while (i > 0 && j > 0) {
    const dir = trace[i * cols + j];

    if (dir === DIR_DIAG) {
      const tTok = target[tStart + i - 1] ?? "";
      const rTok = transcript[rStart + j - 1] ?? "";
      const scored = scoreTokenPair(tTok, rTok);

      if (scored.matched) {
        result[i - 1] = { transcriptIndex: rStart + j - 1, weight: scored.weight };
      }

      i -= 1;
      j -= 1;
    } else if (dir === DIR_UP) {
      i -= 1;
    } else {
      j -= 1;
    }
  }

  return result;
};

const tokenVoteKeys = (
  tokens: ReadonlyArray<string>,
  offset: number,
  length: number,
  index: number,
): ReadonlyArray<{ readonly key: string; readonly weight: number }> => {
  const tok = tokens[offset + index] ?? "";

  if (tok === "") return [];

  const keys: Array<{ readonly key: string; readonly weight: number }> = [];

  if (CJK_SCRIPT_CHAR.test(tok)) {
    if (index + 1 < length) {
      const next = tokens[offset + index + 1] ?? "";

      if (next !== "") keys.push({ key: `b:${tok}\u0000${next}`, weight: 3 });
    }

    return keys;
  }

  if (tok.length >= 3) keys.push({ key: `e:${tok}`, weight: 3 });

  if (tok.length >= 5) {
    keys.push({ key: `p:${tok.slice(0, 4)}`, weight: 2 });
    keys.push({ key: `s:${tok.slice(-4)}`, weight: 2 });
  }

  return keys;
};

/**
 * Estimates a coarse diagonal offset (`rIdx - tIdx`) in O(N) via rare exact and stemmed token
 * histogram voting so shifted transcripts with fuzzy ASR stay centered inside the DP band.
 */
const estimateDiagonalOffset = (
  target: ReadonlyArray<string>,
  transcript: ReadonlyArray<string>,
  tStart: number,
  tLen: number,
  rStart: number,
  rLen: number,
): number | null => {
  const index = new Map<string, Array<number> | null>();

  for (let j = 0; j < rLen; j += 1) {
    for (const { key } of tokenVoteKeys(transcript, rStart, rLen, j)) {
      const existing = index.get(key);

      if (existing === undefined) {
        index.set(key, [j]);
      } else if (existing !== null) {
        if (existing.length >= MAX_KEY_OCCURRENCES) {
          index.set(key, null);
        } else {
          existing.push(j);
        }
      }
    }
  }

  const binVotes = new Map<number, number>();
  const step = Math.max(1, Math.floor(tLen / 3000));
  let sampled = 0;

  for (let i = 0; i < tLen; i += step) {
    sampled += 1;

    for (const { key, weight } of tokenVoteKeys(target, tStart, tLen, i)) {
      const hits = index.get(key);

      if (hits === undefined || hits === null) continue;

      for (const j of hits) {
        const bin = Math.round((j - i) / DIAG_BIN_WIDTH) * DIAG_BIN_WIDTH;
        binVotes.set(bin, (binVotes.get(bin) ?? 0) + weight);
      }
    }
  }

  if (binVotes.size === 0) return null;

  let bestBin = 0;
  let bestScore = 0;

  for (const [bin, direct] of binVotes) {
    const smoothed =
      direct +
      (binVotes.get(bin - DIAG_BIN_WIDTH) ?? 0) +
      (binVotes.get(bin + DIAG_BIN_WIDTH) ?? 0);

    if (smoothed > bestScore) {
      bestScore = smoothed;
      bestBin = bin;
    }
  }

  const minVotes = Math.max(18, Math.min(80, Math.round(sampled * 0.12)));

  if (bestScore < minVotes) return null;

  const exactDiffs: Array<number> = [];

  for (let i = 0; i < tLen; i += step) {
    for (const { key } of tokenVoteKeys(target, tStart, tLen, i)) {
      const hits = index.get(key);

      if (hits === undefined || hits === null) continue;

      for (const j of hits) {
        const diff = j - i;

        if (Math.abs(diff - bestBin) <= DIAG_BIN_WIDTH * 2) {
          exactDiffs.push(diff);
        }
      }
    }
  }

  return exactDiffs.length > 0 ? Math.round(medianOf(exactDiffs)) : bestBin;
};

/**
 * Banded Needleman-Wunsch DP for very long segments (e.g. feature-length scripts without anchors),
 * bounding memory to `O(tLen * bandWidth)` and optionally centering on a coarse diagonal shift.
 */
const alignBandedDp = (
  target: ReadonlyArray<string>,
  transcript: ReadonlyArray<string>,
  tStart: number,
  tLen: number,
  rStart: number,
  rLen: number,
  halfWidth: number,
  freeTranscriptEnds: boolean,
  diagOffset: number | null,
): ReadonlyArray<TokenMatch | null> => {
  const result: Array<TokenMatch | null> = Array.from({ length: tLen }, () => null);

  if (tLen === 0 || rLen === 0) return result;

  const width = halfWidth * 2 + 1;
  const rowOffsets = new Int32Array(tLen + 1);
  const trace = new Uint8Array((tLen + 1) * width);
  const targetMasks = buildTokenMasks(target, tStart, tLen);
  const transcriptMasks = buildTokenMasks(transcript, rStart, rLen);
  let prev = new Int32Array(width);
  let curr = new Int32Array(width);
  prev.fill(NEG_INF);

  const centerOf = (i: number): number =>
    diagOffset !== null
      ? Math.max(0, Math.min(rLen, i + diagOffset))
      : Math.round((i * rLen) / tLen);

  const firstOffset = Math.max(0, Math.min(rLen, centerOf(0) - halfWidth));
  rowOffsets[0] = firstOffset;

  for (let j = firstOffset; j <= Math.min(rLen, firstOffset + width - 1); j += 1) {
    const col = j - firstOffset;
    prev[col] = freeTranscriptEnds ? 0 : j * GAP_TRANSCRIPT;
    trace[col] = DIR_LEFT;
  }

  for (let i = 1; i <= tLen; i += 1) {
    const tTok = target[tStart + i - 1] ?? "";
    const tMask = targetMasks[i - 1] ?? 0;
    const prevOff = rowOffsets[i - 1] ?? 0;
    const off = Math.max(0, Math.min(rLen, centerOf(i) - halfWidth));
    rowOffsets[i] = off;
    curr.fill(NEG_INF);

    const jEnd = Math.min(rLen, off + width - 1);

    for (let j = off; j <= jEnd; j += 1) {
      const col = j - off;
      let best = NEG_INF;
      let dir = DIR_UP;

      if (j > 0) {
        const prevDiagCol = j - 1 - prevOff;

        if (prevDiagCol >= 0 && prevDiagCol < width) {
          const prevVal = prev[prevDiagCol] ?? NEG_INF;

          if (prevVal > NEG_INF / 2) {
            const rTok = transcript[rStart + j - 1] ?? "";
            const rMask = transcriptMasks[j - 1] ?? 0;
            const cand = prevVal + scoreTokenPair(tTok, rTok, tMask, rMask).score;

            if (cand > best) {
              best = cand;
              dir = DIR_DIAG;
            }
          }
        }
      }

      const prevUpCol = j - prevOff;

      if (prevUpCol >= 0 && prevUpCol < width) {
        const prevVal = prev[prevUpCol] ?? NEG_INF;

        if (prevVal > NEG_INF / 2) {
          const cand = prevVal + GAP_TARGET;

          if (cand > best) {
            best = cand;
            dir = DIR_UP;
          }
        }
      }

      if (col > 0) {
        const leftVal = curr[col - 1] ?? NEG_INF;

        if (leftVal > NEG_INF / 2) {
          const cand = leftVal + GAP_TRANSCRIPT;

          if (cand > best) {
            best = cand;
            dir = DIR_LEFT;
          }
        }
      }

      curr[col] = best;
      trace[i * width + col] = dir;
    }

    const swap = prev;
    prev = curr;
    curr = swap;
  }

  let i = tLen;
  const lastOff = rowOffsets[tLen] ?? 0;
  const lastEnd = Math.min(rLen, lastOff + width - 1);
  let j = lastEnd;

  if (freeTranscriptEnds || rLen > lastEnd || rLen < lastOff) {
    let bestEnd = prev[j - lastOff] ?? NEG_INF;

    for (let candJ = lastOff; candJ <= lastEnd; candJ += 1) {
      const score = prev[candJ - lastOff] ?? NEG_INF;

      if (score > bestEnd) {
        bestEnd = score;
        j = candJ;
      }
    }
  }

  while (i > 0 && j > 0) {
    const off = rowOffsets[i] ?? 0;
    const col = j - off;

    if (col < 0 || col >= width) break;

    const dir = trace[i * width + col];

    if (dir === DIR_DIAG) {
      const tTok = target[tStart + i - 1] ?? "";
      const rTok = transcript[rStart + j - 1] ?? "";
      const scored = scoreTokenPair(tTok, rTok);

      if (scored.matched) {
        result[i - 1] = { transcriptIndex: rStart + j - 1, weight: scored.weight };
      }

      i -= 1;
      j -= 1;
    } else if (dir === DIR_UP) {
      i -= 1;
    } else {
      j -= 1;
    }
  }

  return result;
};

interface Anchor {
  readonly targetIndex: number;
  readonly transcriptIndex: number;
}

const indexUniqueBigrams = (tokens: ReadonlyArray<string>): ReadonlyMap<string, number> => {
  const positions = new Map<string, number>();

  for (let i = 0; i + 1 < tokens.length; i += 1) {
    const key = `${tokens[i] ?? ""}\u0000${tokens[i + 1] ?? ""}`;
    positions.set(key, positions.has(key) ? -1 : i);
  }

  const unique = new Map<string, number>();

  for (const [key, pos] of positions) {
    if (pos >= 0) unique.set(key, pos);
  }

  return unique;
};

/** Finds unique bigram anchors and extracts their Longest Increasing Subsequence in transcript order. */
const findMonotonicAnchors = (
  target: ReadonlyArray<string>,
  transcript: ReadonlyArray<string>,
): ReadonlyArray<Anchor> => {
  const targetBigrams = indexUniqueBigrams(target);
  const transcriptBigrams = indexUniqueBigrams(transcript);
  const candidates: Array<Anchor> = [];

  for (const [key, targetIndex] of targetBigrams) {
    const transcriptIndex = transcriptBigrams.get(key);

    if (transcriptIndex !== undefined) {
      candidates.push({ targetIndex, transcriptIndex });
    }
  }

  if (candidates.length === 0) return [];

  candidates.sort((a, b) => a.targetIndex - b.targetIndex);

  // Patience sorting LIS on `transcriptIndex`.
  const tails: Array<number> = [];
  const tailIndices: Array<number> = [];
  const prevIdx = new Int32Array(candidates.length).fill(-1);

  for (let i = 0; i < candidates.length; i += 1) {
    const val = candidates[i]?.transcriptIndex ?? 0;
    let lo = 0;
    let hi = tails.length;

    while (lo < hi) {
      const mid = (lo + hi) >>> 1;

      if ((tails[mid] ?? 0) < val) lo = mid + 1;
      else hi = mid;
    }

    tails[lo] = val;
    tailIndices[lo] = i;
    prevIdx[i] = lo > 0 ? (tailIndices[lo - 1] ?? -1) : -1;
  }

  const lis: Array<Anchor> = [];
  let cursor = tailIndices.at(-1) ?? -1;

  while (cursor !== -1) {
    const anchor = candidates[cursor];

    if (anchor !== undefined) lis.push(anchor);
    cursor = prevIdx[cursor] ?? -1;
  }

  lis.reverse();

  return lis;
};

const alignSegment = (
  target: ReadonlyArray<string>,
  transcript: ReadonlyArray<string>,
  tStart: number,
  tLen: number,
  rStart: number,
  rLen: number,
  freeTranscriptEnds: boolean,
): ReadonlyArray<TokenMatch | null> => {
  if (tLen === 0 || rLen === 0) return Array.from({ length: tLen }, () => null);

  if (tLen * rLen <= FULL_DP_CELL_LIMIT) {
    return alignDenseDp(target, transcript, tStart, tLen, rStart, rLen, freeTranscriptEnds);
  }

  const diagOffset = estimateDiagonalOffset(target, transcript, tStart, tLen, rStart, rLen);
  const maxHalfForBudget = Math.max(32, Math.floor((MAX_DP_CELLS / Math.max(1, tLen) - 1) / 2));
  const desiredHalf = diagOffset !== null ? 256 : Math.max(256, Math.abs(rLen - tLen) + 128);
  const halfWidth = Math.min(MAX_BAND_HALF_WIDTH, maxHalfForBudget, desiredHalf);

  return alignBandedDp(
    target,
    transcript,
    tStart,
    tLen,
    rStart,
    rLen,
    halfWidth,
    freeTranscriptEnds,
    diagOffset,
  );
};

/**
 * Runs monotonic sequence alignment from `target` words to `transcript` words.
 * Uses exact semi-global Needleman-Wunsch for songs and clips, and anchor-partitioned banded DP
 * for feature-length transcripts so mid-movie cuts and large offsets align accurately in bounded RAM.
 */
const alignWordSequences = (
  target: ReadonlyArray<string>,
  transcript: ReadonlyArray<string>,
): ReadonlyArray<TokenMatch | null> => {
  if (target.length === 0 || transcript.length === 0) {
    return Array.from({ length: target.length }, () => null);
  }

  if (target.length * transcript.length <= FULL_DP_CELL_LIMIT) {
    return alignDenseDp(target, transcript, 0, target.length, 0, transcript.length, true);
  }

  const anchors = findMonotonicAnchors(target, transcript);

  if (anchors.length === 0) {
    return alignSegment(target, transcript, 0, target.length, 0, transcript.length, true);
  }

  const output: Array<TokenMatch | null> = Array.from({ length: target.length }, () => null);
  let tCursor = 0;
  let rCursor = 0;

  for (const anchor of anchors) {
    if (anchor.targetIndex < tCursor || anchor.transcriptIndex < rCursor) continue;

    const seg = alignSegment(
      target,
      transcript,
      tCursor,
      anchor.targetIndex - tCursor,
      rCursor,
      anchor.transcriptIndex - rCursor,
      tCursor === 0,
    );

    for (let k = 0; k < seg.length; k += 1) {
      output[tCursor + k] = seg[k] ?? null;
    }

    output[anchor.targetIndex] = { transcriptIndex: anchor.transcriptIndex, weight: 1 };
    output[anchor.targetIndex + 1] = { transcriptIndex: anchor.transcriptIndex + 1, weight: 1 };
    tCursor = anchor.targetIndex + 2;
    rCursor = anchor.transcriptIndex + 2;
  }

  const tail = alignSegment(
    target,
    transcript,
    tCursor,
    target.length - tCursor,
    rCursor,
    transcript.length - rCursor,
    true,
  );

  for (let k = 0; k < tail.length; k += 1) {
    output[tCursor + k] = tail[k] ?? null;
  }

  return output;
};

interface SanitizedTranscriptWord {
  readonly normalized: string;
  readonly startMs: number;
  readonly endMs: number;
}

const sanitizeTranscript = (
  words: ReadonlyArray<TranscriptWord>,
): ReadonlyArray<SanitizedTranscriptWord> => {
  const sanitized: Array<SanitizedTranscriptWord> = [];
  let lastStartMs = 0;

  for (const word of words) {
    if (!Number.isFinite(word.startMs) || !Number.isFinite(word.endMs)) continue;

    const tokens = tokenizeForMatching(word.text);

    if (tokens.length === 0) continue;

    const rawStart = Math.max(lastStartMs, Math.max(0, Math.round(word.startMs)));
    const rawEnd = Math.max(rawStart, Math.round(word.endMs));
    const span = rawEnd - rawStart;

    for (let index = 0; index < tokens.length; index += 1) {
      const tok = tokens[index];

      if (tok === undefined) continue;

      const subStart = Math.round(rawStart + (span * index) / tokens.length);

      const subEnd = Math.max(
        subStart,
        Math.round(rawStart + (span * (index + 1)) / tokens.length),
      );

      sanitized.push({ normalized: tok, startMs: subStart, endMs: subEnd });
      lastStartMs = subStart;
    }
  }

  return sanitized;
};

const medianOf = (values: ReadonlyArray<number>): number => {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);

  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;

  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
};

interface CueTokenMatch {
  readonly tokenIndex: number;
  readonly startMs: number;
  readonly endMs: number;
}

const filterTemporalOutliers = (
  matches: ReadonlyArray<CueTokenMatch>,
  maxDeviationMs: number,
): ReadonlyArray<CueTokenMatch> => {
  if (matches.length < 3) return matches;

  const med = medianOf(matches.map((item) => item.startMs));
  const kept = matches.filter((item) => Math.abs(item.startMs - med) <= maxDeviationMs);

  return kept.length > 0 ? kept : matches;
};

/**
 * Aligns WebVTT subtitle cues to timed transcript words using monotonic sequence alignment.
 * Preserves all original cue markup and SDH annotations, interpolates unmatched/SDH-only cues
 * between aligned anchors, enforces monotonic non-overlapping timestamps, and rejects alignment
 * cleanly when `matchedWordRatio` falls below the confidence gate.
 */
export const alignCuesToWords = (
  cues: ReadonlyArray<WebVttCue>,
  transcript: ReadonlyArray<TranscriptWord>,
  options: AlignCuesOptions = {},
): CueAlignmentResult => {
  const minRatio = options.minMatchedWordRatio ?? DEFAULT_MIN_MATCHED_RATIO;
  const minCueDurationMs = options.minCueDurationMs ?? DEFAULT_MIN_CUE_DURATION_MS;
  const maxCueDurationMs = options.maxCueDurationMs ?? DEFAULT_MAX_CUE_DURATION_MS;

  const spoken = sanitizeTranscript(transcript);

  const cueTokens: Array<{
    readonly cueIndex: number;
    readonly tokenIndex: number;
    readonly token: string;
  }> = [];

  const cueTokenCounts = new Int32Array(cues.length);

  for (let cueIndex = 0; cueIndex < cues.length; cueIndex += 1) {
    const cue = cues[cueIndex];

    if (cue === undefined) continue;
    const tokens = tokenizeForMatching(cue.payload);
    cueTokenCounts[cueIndex] = tokens.length;

    for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex += 1) {
      const token = tokens[tokenIndex];

      if (token !== undefined) {
        cueTokens.push({ cueIndex, tokenIndex, token });
      }
    }
  }

  if (cueTokens.length === 0 || spoken.length === 0) {
    return {
      aligned: false,
      reason: "empty-input",
      matchedWordRatio: 0,
      matchedWords: 0,
      totalWords: cueTokens.length,
      cues,
    };
  }

  const alignedTokens = alignWordSequences(
    cueTokens.map((item) => item.token),
    spoken.map((item) => item.normalized),
  );

  let matchedWords = 0;
  let weightedSum = 0;
  const perCueMatches: Array<Array<CueTokenMatch>> = Array.from({ length: cues.length }, () => []);

  for (let idx = 0; idx < cueTokens.length; idx += 1) {
    const match = alignedTokens[idx];
    const info = cueTokens[idx];

    if (match === null || match === undefined || info === undefined) continue;
    const word = spoken[match.transcriptIndex];

    if (word === undefined) continue;
    matchedWords += 1;
    weightedSum += match.weight;
    perCueMatches[info.cueIndex]?.push({
      tokenIndex: info.tokenIndex,
      startMs: word.startMs,
      endMs: word.endMs,
    });
  }

  const matchedWordRatio = weightedSum / cueTokens.length;
  const minAbsoluteMatches = Math.min(3, cueTokens.length);

  if (matchedWordRatio < minRatio || matchedWords < minAbsoluteMatches) {
    return {
      aligned: false,
      reason: "low-confidence",
      matchedWordRatio,
      matchedWords,
      totalWords: cueTokens.length,
      cues,
    };
  }

  interface AnchorTiming {
    readonly cueIndex: number;
    readonly startMs: number;
    readonly endMs: number;
    readonly origStartMs: number;
    readonly origEndMs: number;
  }

  const anchored: Array<AnchorTiming | null> = Array.from({ length: cues.length }, () => null);
  let alignedCues = 0;

  for (let cueIndex = 0; cueIndex < cues.length; cueIndex += 1) {
    const cue = cues[cueIndex];
    const rawMatches = perCueMatches[cueIndex];

    if (cue === undefined || rawMatches === undefined || rawMatches.length === 0) continue;

    const origDuration = Math.max(minCueDurationMs, cue.endMs - cue.startMs);
    const filtered = filterTemporalOutliers(rawMatches, Math.max(6000, origDuration * 2));
    const first = filtered[0];
    const last = filtered.at(-1);

    if (first === undefined || last === undefined) continue;

    const totalInCue = cueTokenCounts[cueIndex] ?? 1;
    const leadMissing = first.tokenIndex;
    const tailMissing = Math.max(0, totalInCue - 1 - last.tokenIndex);

    const leadPad = Math.min(leadMissing * 220, 1400);
    const tailPad = Math.min(tailMissing * 220, 1400);

    const startMs = Math.max(0, first.startMs - leadPad);

    const rawEnd = Math.max(
      startMs + Math.min(minCueDurationMs, origDuration),
      last.endMs + tailPad,
    );

    const maxAllowedDur = Math.max(maxCueDurationMs, Math.round(origDuration * 1.8));
    const endMs = Math.min(rawEnd, startMs + maxAllowedDur);

    anchored[cueIndex] = {
      cueIndex,
      startMs,
      endMs,
      origStartMs: cue.startMs,
      origEndMs: cue.endMs,
    };
    alignedCues += 1;
  }

  if (alignedCues === 0) {
    return {
      aligned: false,
      reason: "insufficient-anchors",
      matchedWordRatio,
      matchedWords,
      totalWords: cueTokens.length,
      cues,
    };
  }

  const prevAnchor: Array<AnchorTiming | null> = Array.from({ length: cues.length }, () => null);
  const nextAnchor: Array<AnchorTiming | null> = Array.from({ length: cues.length }, () => null);

  let lastSeen: AnchorTiming | null = null;

  for (let i = 0; i < cues.length; i += 1) {
    if (anchored[i] !== null) lastSeen = anchored[i] ?? null;
    prevAnchor[i] = lastSeen;
  }

  let nextSeen: AnchorTiming | null = null;

  for (let i = cues.length - 1; i >= 0; i -= 1) {
    if (anchored[i] !== null) nextSeen = anchored[i] ?? null;
    nextAnchor[i] = nextSeen;
  }

  const draft: Array<{ startMs: number; endMs: number; cue: WebVttCue }> = [];

  for (let i = 0; i < cues.length; i += 1) {
    const cue = cues[i];

    if (cue === undefined) continue;
    const hit = anchored[i];

    if (hit !== null && hit !== undefined) {
      draft.push({ startMs: hit.startMs, endMs: hit.endMs, cue });
      continue;
    }

    const prev = prevAnchor[i] ?? null;
    const next = nextAnchor[i] ?? null;
    const origDur = Math.max(MIN_CUE_MS, cue.endMs - cue.startMs);

    if (prev !== null && next !== null) {
      const origSpan = next.origStartMs - prev.origStartMs;

      const frac =
        origSpan > 0 ? Math.min(1, Math.max(0, (cue.startMs - prev.origStartMs) / origSpan)) : 0.5;

      const startMs = Math.max(0, Math.round(prev.startMs + frac * (next.startMs - prev.startMs)));
      draft.push({ startMs, endMs: startMs + origDur, cue });
    } else if (next !== null) {
      const shift = next.startMs - next.origStartMs;
      const rawStartMs = Math.round(cue.startMs + shift);
      const rawEndMs = Math.round(cue.endMs + shift);

      if (rawEndMs <= 0) continue;

      const startMs = Math.max(0, rawStartMs);
      draft.push({ startMs, endMs: Math.max(startMs + MIN_CUE_MS, rawEndMs), cue });
    } else if (prev !== null) {
      const shift = prev.startMs - prev.origStartMs;
      const rawStartMs = Math.round(cue.startMs + shift);
      const rawEndMs = Math.round(cue.endMs + shift);

      if (rawEndMs <= 0) continue;

      const startMs = Math.max(0, rawStartMs);
      draft.push({ startMs, endMs: Math.max(startMs + MIN_CUE_MS, rawEndMs), cue });
    } else {
      const startMs = Math.max(0, Math.round(cue.startMs));
      draft.push({ startMs, endMs: startMs + origDur, cue });
    }
  }

  // Enforce monotonic cue start ordering and positive durations while preserving legitimate
  // overlapping or simultaneous WebVTT cues (such as dual speakers or positioned signs).
  const finalCues: Array<WebVttCue> = [];
  const keptOffsetsMs: Array<number> = [];
  let priorOrigEndMs: number | null = null;

  for (const entry of draft) {
    let startMs = Math.max(0, Math.round(entry.startMs));
    let endMs = Math.max(startMs + MIN_CUE_MS, Math.round(entry.endMs));
    const prior = finalCues.at(-1);

    if (prior !== undefined) {
      if (startMs < prior.startMs) {
        startMs = prior.startMs;

        if (endMs < startMs + MIN_CUE_MS) {
          endMs = startMs + MIN_CUE_MS;
        }
      }

      const origOverlapped = priorOrigEndMs !== null && entry.cue.startMs < priorOrigEndMs;

      if (!origOverlapped && prior.endMs > startMs && startMs >= prior.startMs + MIN_CUE_MS) {
        finalCues[finalCues.length - 1] = {
          ...prior,
          endMs: startMs,
        };
      }
    }

    finalCues.push({
      id: entry.cue.id,
      startMs,
      endMs,
      settings: entry.cue.settings,
      payload: entry.cue.payload,
    });
    keptOffsetsMs.push(startMs - entry.cue.startMs);
    priorOrigEndMs = entry.cue.endMs;
  }

  const roundedMedian = keptOffsetsMs.length > 0 ? Math.round(medianOf(keptOffsetsMs)) : 0;
  const medianOffsetMs = roundedMedian === 0 ? 0 : roundedMedian;

  return {
    aligned: true,
    matchedWordRatio,
    matchedWords,
    totalWords: cueTokens.length,
    alignedCues,
    medianOffsetMs,
    cues: finalCues,
  };
};

interface SurfaceSpan {
  readonly surface: string;
  readonly tokens: ReadonlyArray<string>;
}

const splitCjkChunk = (chunk: string): ReadonlyArray<string> => {
  const pieces = chunk.match(CJK_SURFACE_PIECE) ?? [chunk];
  const spans: Array<string> = [];
  let pendingPrefix = "";

  for (const piece of pieces) {
    if (tokenizeForMatching(piece).length === 0) {
      const last = spans.at(-1);

      if (last !== undefined) {
        spans[spans.length - 1] = `${last}${piece}`;
      } else {
        pendingPrefix += piece;
      }
    } else {
      spans.push(`${pendingPrefix}${piece}`);
      pendingPrefix = "";
    }
  }

  if (pendingPrefix !== "") {
    spans.push(pendingPrefix);
  }

  return spans;
};

const splitLineIntoSpans = (lineText: string): ReadonlyArray<SurfaceSpan> => {
  const trimmed = lineText.trim();

  if (trimmed === "") return [];

  const chunks = trimmed.match(/\S+\s*/gu) ?? [];

  return chunks.flatMap((chunk) => {
    const surfaces = CJK_SCRIPT_CHAR.test(chunk) ? splitCjkChunk(chunk) : [chunk];

    return surfaces.map((surface) => ({
      surface,
      tokens: tokenizeForMatching(surface),
    }));
  });
};

const isStructuralHeader = (trimmed: string): boolean => STRUCTURAL_SECTION_HEADER.test(trimmed);

/**
 * Aligns plain or synced lyrics to timed transcript words, returning a schema-verified
 * `LyricBody.Synced` with word-level `LyricWord[]` karaoke timings on aligned lines.
 * Returns `{ aligned: false, body }` untouched when confidence or monotonic sanity checks fail.
 */
export const alignLyricsToWords = (
  body: LyricBody,
  transcript: ReadonlyArray<TranscriptWord>,
  options: AlignLyricsOptions = {},
): LyricAlignmentResult => {
  const minRatio = options.minMatchedWordRatio ?? DEFAULT_MIN_MATCHED_RATIO;
  const spoken = sanitizeTranscript(transcript);

  interface SourceLine {
    readonly text: string;
    readonly voice: string | null;
    readonly originalStartMs: number | null;
    readonly spans: ReadonlyArray<SurfaceSpan>;
  }

  const rawLines: ReadonlyArray<SourceLine> = LyricBody.match(body, {
    Plain: ({ text }) =>
      textLines(text).flatMap((raw): ReadonlyArray<SourceLine> => {
        const trimmed = raw.trim();

        return trimmed === "" || isStructuralHeader(trimmed)
          ? []
          : [
              {
                text: trimmed,
                voice: null,
                originalStartMs: null,
                spans: splitLineIntoSpans(trimmed),
              },
            ];
      }),
    Synced: ({ lines }) =>
      lines.flatMap((line): ReadonlyArray<SourceLine> => {
        const trimmed = line.text.trim();

        return trimmed === "" || isStructuralHeader(trimmed)
          ? []
          : [
              {
                text: trimmed,
                voice: line.voice,
                originalStartMs: line.startMs,
                spans: splitLineIntoSpans(trimmed),
              },
            ];
      }),
  });

  const flatTokens: Array<{
    readonly lineIndex: number;
    readonly spanIndex: number;
    readonly token: string;
  }> = [];

  let linesWithTokens = 0;

  for (let lineIndex = 0; lineIndex < rawLines.length; lineIndex += 1) {
    const line = rawLines[lineIndex];

    if (line === undefined) continue;
    let hasToken = false;

    for (let spanIndex = 0; spanIndex < line.spans.length; spanIndex += 1) {
      const span = line.spans[spanIndex];

      if (span === undefined) continue;

      for (const token of span.tokens) {
        hasToken = true;
        flatTokens.push({ lineIndex, spanIndex, token });
      }
    }

    if (hasToken) linesWithTokens += 1;
  }

  if (flatTokens.length === 0 || spoken.length === 0) {
    return {
      aligned: false,
      reason: "empty-input",
      matchedWordRatio: 0,
      matchedWords: 0,
      totalWords: flatTokens.length,
      body,
    };
  }

  const alignedTokens = alignWordSequences(
    flatTokens.map((item) => item.token),
    spoken.map((item) => item.normalized),
  );

  let matchedWords = 0;
  let weightedSum = 0;

  const spanBounds: Array<Array<{ startMs: number; endMs: number } | null>> = rawLines.map((line) =>
    Array.from({ length: line.spans.length }, () => null),
  );

  for (let idx = 0; idx < flatTokens.length; idx += 1) {
    const match = alignedTokens[idx];
    const info = flatTokens[idx];

    if (match === null || match === undefined || info === undefined) continue;
    const word = spoken[match.transcriptIndex];

    if (word === undefined) continue;
    matchedWords += 1;
    weightedSum += match.weight;

    const lineSpans = spanBounds[info.lineIndex];

    if (lineSpans === undefined) continue;
    const current = lineSpans[info.spanIndex];

    lineSpans[info.spanIndex] =
      current === null || current === undefined
        ? { startMs: word.startMs, endMs: word.endMs }
        : {
            startMs: Math.min(current.startMs, word.startMs),
            endMs: Math.max(current.endMs, word.endMs),
          };
  }

  const matchedWordRatio = weightedSum / flatTokens.length;
  const minAbsoluteMatches = Math.min(2, flatTokens.length);

  if (matchedWordRatio < minRatio || matchedWords < minAbsoluteMatches) {
    return {
      aligned: false,
      reason: "low-confidence",
      matchedWordRatio,
      matchedWords,
      totalWords: flatTokens.length,
      body,
    };
  }

  // Build aligned lines with per-word timing for lines that matched at least one word.
  interface BuiltLine {
    readonly lineIndex: number;
    readonly text: string;
    readonly voice: string | null;
    readonly aligned: boolean;
    startMs: number;
    endMs: number;
    words: Array<{ text: string; startMs: number; endMs: number }> | null;
  }

  const built: Array<BuiltLine> = [];
  let alignedLines = 0;

  for (let lineIndex = 0; lineIndex < rawLines.length; lineIndex += 1) {
    const line = rawLines[lineIndex];
    const bounds = spanBounds[lineIndex];

    if (line === undefined || bounds === undefined) continue;

    const rawMatchedSpans = bounds.flatMap((bound, spanIndex) =>
      bound === null ? [] : [{ tokenIndex: spanIndex, startMs: bound.startMs, endMs: bound.endMs }],
    );

    if (rawMatchedSpans.length === 0) {
      built.push({
        lineIndex,
        text: line.text,
        voice: line.voice,
        aligned: false,
        startMs: line.originalStartMs ?? 0,
        endMs: (line.originalStartMs ?? 0) + 1000,
        words: null,
      });
      continue;
    }

    const filteredSpans = filterTemporalOutliers(rawMatchedSpans, 6000);

    const cleanedBounds: Array<{ startMs: number; endMs: number } | null> = Array.from(
      { length: line.spans.length },
      () => null,
    );

    for (const item of filteredSpans) {
      cleanedBounds[item.tokenIndex] = { startMs: item.startMs, endMs: item.endMs };
    }

    // Interpolate unmatched spans within this line smoothly between matched neighbors.
    const wordList: Array<{ text: string; startMs: number; endMs: number }> = [];

    for (let s = 0; s < line.spans.length; s += 1) {
      const span = line.spans[s];

      if (span === undefined) continue;
      const direct = cleanedBounds[s];
      let startMs: number;
      let endMs: number;

      if (direct !== null && direct !== undefined) {
        startMs = direct.startMs;
        endMs = Math.max(direct.startMs, direct.endMs);
      } else {
        let prevIdx = s - 1;

        while (prevIdx >= 0 && cleanedBounds[prevIdx] === null) prevIdx -= 1;
        let nextIdx = s + 1;

        while (nextIdx < line.spans.length && cleanedBounds[nextIdx] === null) nextIdx += 1;

        const prevBound = prevIdx >= 0 ? cleanedBounds[prevIdx] : null;
        const nextBound = nextIdx < line.spans.length ? cleanedBounds[nextIdx] : null;

        if (
          prevBound !== null &&
          prevBound !== undefined &&
          nextBound !== null &&
          nextBound !== undefined
        ) {
          const steps = nextIdx - prevIdx;
          const gapStart = prevBound.endMs;
          const gapEnd = Math.max(gapStart, nextBound.startMs);
          const pos = s - prevIdx;
          startMs = Math.round(gapStart + ((gapEnd - gapStart) * (pos - 1)) / (steps - 1));
          endMs = Math.round(gapStart + ((gapEnd - gapStart) * pos) / (steps - 1));
        } else if (nextBound !== null && nextBound !== undefined) {
          const dist = nextIdx - s;
          startMs = Math.max(0, nextBound.startMs - dist * 220);
          endMs = Math.max(startMs, nextBound.startMs - (dist - 1) * 220);
        } else if (prevBound !== null && prevBound !== undefined) {
          const dist = s - prevIdx;
          startMs = prevBound.endMs + (dist - 1) * 220;
          endMs = prevBound.endMs + dist * 220;
        } else {
          startMs = 0;
          endMs = 200;
        }
      }

      const lastWord = wordList.at(-1);

      if (lastWord !== undefined) {
        if (startMs < lastWord.startMs) startMs = lastWord.startMs;

        if (lastWord.endMs > startMs) lastWord.endMs = Math.max(lastWord.startMs, startMs);
      }

      if (endMs < startMs) endMs = startMs;

      const isFirst = s === 0;
      const isLast = s === line.spans.length - 1;

      const surface = isLast
        ? isFirst
          ? span.surface.trim()
          : span.surface.trimEnd()
        : isFirst
          ? span.surface.trimStart()
          : span.surface;

      if (surface !== "") {
        wordList.push({ text: surface, startMs, endMs });
      }
    }

    const firstWord = wordList[0];
    const lastWord = wordList.at(-1);

    if (firstWord === undefined || lastWord === undefined) {
      built.push({
        lineIndex,
        text: line.text,
        voice: line.voice,
        aligned: false,
        startMs: line.originalStartMs ?? 0,
        endMs: (line.originalStartMs ?? 0) + 1000,
        words: null,
      });
      continue;
    }

    alignedLines += 1;
    built.push({
      lineIndex,
      text: line.text,
      voice: line.voice,
      aligned: true,
      startMs: firstWord.startMs,
      endMs: Math.max(firstWord.startMs, lastWord.endMs),
      words: wordList,
    });
  }

  if (linesWithTokens > 0 && alignedLines / linesWithTokens < 0.5) {
    return {
      aligned: false,
      reason: "low-confidence",
      matchedWordRatio,
      matchedWords,
      totalWords: flatTokens.length,
      body,
    };
  }

  // Monotonic & duration sanity check across aligned lines.
  const durationLimit =
    options.durationMs !== undefined ? options.durationMs + 5000 : Number.POSITIVE_INFINITY;

  for (const item of built) {
    if (!item.aligned) continue;

    if (item.startMs < 0 || item.startMs > durationLimit) {
      return {
        aligned: false,
        reason: "non-monotonic",
        matchedWordRatio,
        matchedWords,
        totalWords: flatTokens.length,
        body,
      };
    }
  }

  // Interpolate unmatched lines between surrounding aligned lines.
  for (let i = 0; i < built.length; i += 1) {
    const entry = built[i];

    if (entry === undefined || entry.aligned) continue;

    let prevIdx = i - 1;

    while (prevIdx >= 0 && !(built[prevIdx]?.aligned ?? false)) prevIdx -= 1;
    let nextIdx = i + 1;

    while (nextIdx < built.length && !(built[nextIdx]?.aligned ?? false)) nextIdx += 1;

    const prev = prevIdx >= 0 ? built[prevIdx] : undefined;
    const next = nextIdx < built.length ? built[nextIdx] : undefined;

    if (prev !== undefined && next !== undefined) {
      const steps = nextIdx - prevIdx;
      const spanStart = prev.endMs;
      const spanEnd = Math.max(spanStart, next.startMs);
      const pos = i - prevIdx;
      entry.startMs = Math.round(spanStart + ((spanEnd - spanStart) * (pos - 1)) / steps);
      entry.endMs = Math.max(
        entry.startMs,
        Math.round(spanStart + ((spanEnd - spanStart) * pos) / steps),
      );
    } else if (next !== undefined) {
      const dist = nextIdx - i;
      entry.startMs = Math.max(0, next.startMs - dist * 1500);
      entry.endMs = Math.max(entry.startMs, next.startMs - (dist - 1) * 1500);
    } else if (prev !== undefined) {
      const dist = i - prevIdx;
      entry.startMs = prev.endMs + (dist - 1) * 1500;
      entry.endMs = prev.endMs + dist * 1500;
    }
  }

  // Enforce global monotonic line timing and keep word bounds strictly inside each line.
  const finalLines: Array<LyricLine> = [];

  for (let i = 0; i < built.length; i += 1) {
    const entry = built[i];

    if (entry === undefined) continue;

    let startMs = Math.max(0, Math.round(entry.startMs));
    let endMs = Math.max(startMs, Math.round(entry.endMs));
    const prior = finalLines[i - 1];

    if (prior !== undefined) {
      if (startMs < prior.startMs) startMs = prior.startMs;

      if (prior.endMs !== null && prior.endMs > startMs) {
        const clampedPriorEnd = Math.max(prior.startMs, startMs);

        const clampedPriorWords =
          prior.words === null
            ? null
            : Arr.map(prior.words, (w): LyricWord => {
                const wStart = Math.min(w.startMs, clampedPriorEnd);

                const wEnd =
                  w.endMs === null ? null : Math.max(wStart, Math.min(w.endMs, clampedPriorEnd));

                return { text: w.text, startMs: wStart, endMs: wEnd };
              });

        finalLines[i - 1] = {
          text: prior.text,
          startMs: prior.startMs,
          endMs: clampedPriorEnd,
          words: clampedPriorWords,
          voice: prior.voice,
        };
      }

      if (endMs < startMs) endMs = startMs;
    }

    const words =
      entry.words !== null &&
      entry.words.length <= CONVEX_ARRAY_MAX &&
      Arr.isReadonlyArrayNonEmpty(entry.words)
        ? Arr.map(entry.words, (w): LyricWord => {
            const wStart = Math.max(startMs, Math.min(endMs, Math.round(w.startMs)));
            const wEnd = Math.max(wStart, Math.min(endMs, Math.round(w.endMs)));

            return { text: w.text, startMs: wStart, endMs: wEnd };
          })
        : null;

    finalLines.push({
      text: entry.text,
      startMs,
      endMs,
      words,
      voice: entry.voice,
    });
  }

  const verified = timedBody(finalLines);

  if (Result.isFailure(verified) || !LyricBody.guards.Synced(verified.success)) {
    return {
      aligned: false,
      reason: "non-monotonic",
      matchedWordRatio,
      matchedWords,
      totalWords: flatTokens.length,
      body,
    };
  }

  return {
    aligned: true,
    matchedWordRatio,
    matchedWords,
    totalWords: flatTokens.length,
    alignedLines,
    body: verified.success,
  };
};
