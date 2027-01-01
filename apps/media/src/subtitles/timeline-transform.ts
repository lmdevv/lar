/**
 * Pure-TypeScript timeline transformation helpers for WebVTT and ASS subtitle scripts.
 *
 * Raw subtitle files on disk are never mutated; these helpers produce transformed scripts on the
 * fly (or for cache storage keyed by the active transform) and return the original text unchanged
 * when the transform is the identity.
 */
import {
  isIdentityTimingTransform,
  transformTimeMs,
  type TimingTransform,
} from "@lar-media/contracts/timing-transform";

/** A normalized subtitle cue interval in whole milliseconds. */
export interface SubtitleCueInterval {
  readonly startMs: number;
  readonly endMs: number;
}

const WEBVTT_CUE_LINE =
  /^(?<start>(?:\d{2,}:)?\d{2}:\d{2}\.\d{3})(?<sep>[ \t]*-->[ \t]*)(?<end>(?:\d{2,}:)?\d{2}:\d{2}\.\d{3})(?<settings>[^\r\n]*)$/u;

const WEBVTT_INLINE_TIMESTAMP = /<((?:\d{2,}:)?\d{2}:\d{2}\.\d{3})>/gu;

const ASS_TIMESTAMP = /^(?<hours>\d+):(?<minutes>\d{2}):(?<seconds>\d{2})\.(?<centis>\d{2})$/u;

const pad2 = (value: number): string => String(value).padStart(2, "0");

const pad3 = (value: number): string => String(value).padStart(3, "0");

/** Parses a WebVTT timestamp (`HH:MM:SS.mmm` or `MM:SS.mmm`) into milliseconds, or undefined. */
export const parseWebVttTimestampMs = (raw: string): number | undefined => {
  const match =
    /^(?:(?<hours>\d{2,}):)?(?<minutes>\d{2}):(?<seconds>\d{2})\.(?<millis>\d{3})$/u.exec(raw);

  if (match?.groups === undefined) return undefined;

  const hours = match.groups["hours"] === undefined ? 0 : Number(match.groups["hours"]);
  const minutes = Number(match.groups["minutes"]);
  const seconds = Number(match.groups["seconds"]);
  const millis = Number(match.groups["millis"]);

  if (!Number.isSafeInteger(hours) || minutes >= 60 || seconds >= 60) return undefined;

  const ms = ((hours * 60 + minutes) * 60 + seconds) * 1000 + millis;

  return Number.isSafeInteger(ms) && ms >= 0 ? ms : undefined;
};

/** Formats non-negative milliseconds as a WebVTT timestamp (`HH:MM:SS.mmm`). */
export const formatWebVttTimestampMs = (ms: number): string => {
  const clamped = Math.max(0, Math.round(ms));
  const millis = clamped % 1000;
  const totalSeconds = Math.floor(clamped / 1000);
  const seconds = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const minutes = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60);

  return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}.${pad3(millis)}`;
};

/** Parses an ASS timestamp (`H:MM:SS.cc`) into milliseconds, or undefined. */
export const parseAssTimestampMs = (raw: string): number | undefined => {
  const match = ASS_TIMESTAMP.exec(raw.trim());

  if (match?.groups === undefined) return undefined;

  const hours = Number(match.groups["hours"]);
  const minutes = Number(match.groups["minutes"]);
  const seconds = Number(match.groups["seconds"]);
  const centis = Number(match.groups["centis"]);

  if (!Number.isSafeInteger(hours) || minutes >= 60 || seconds >= 60) return undefined;

  const ms = ((hours * 60 + minutes) * 60 + seconds) * 1000 + centis * 10;

  return Number.isSafeInteger(ms) && ms >= 0 ? ms : undefined;
};

/** Formats non-negative milliseconds as an ASS timestamp (`H:MM:SS.cc`). */
export const formatAssTimestampMs = (ms: number): string => {
  const totalCentis = Math.max(0, Math.round(ms / 10));
  const centis = totalCentis % 100;
  const totalSeconds = Math.floor(totalCentis / 100);
  const seconds = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const minutes = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60);

  return `${String(hours)}:${pad2(minutes)}:${pad2(seconds)}.${pad2(centis)}`;
};

type BlockKind = "none" | "header" | "skipped" | "cue" | "pending";

/**
 * Applies a non-destructive timeline transform to every cue timestamp (and inline cue timestamp
 * tag) in `vtt`. Preserves WebVTT headers (including `X-TIMESTAMP-MAP`), `NOTE`/`STYLE`/`REGION`
 * blocks, cue identifiers, cue settings, and line endings. Returns `vtt` unchanged for an identity
 * transform.
 */
export const applyWebVttTransform = (
  vtt: string,
  transform: Pick<TimingTransform, "offsetMs" | "rateScale"> | undefined,
): string => {
  if (isIdentityTimingTransform(transform) || transform === undefined) return vtt;

  const lines = vtt.split("\n");
  let block: BlockKind = "header";

  const rewritten = lines.map((rawLine) => {
    const hasCr = rawLine.endsWith("\r");
    const line = hasCr ? rawLine.slice(0, -1) : rawLine;
    const eol = hasCr ? "\r" : "";

    if (line.trim() === "") {
      block = "none";

      return rawLine;
    }

    if (block === "header") return rawLine;

    if (block === "none") {
      if (
        line === "NOTE" ||
        line.startsWith("NOTE ") ||
        line.startsWith("NOTE\t") ||
        line === "STYLE" ||
        line === "REGION"
      ) {
        block = "skipped";

        return rawLine;
      }

      block = "pending";
    }

    if (block === "skipped") return rawLine;

    if (block === "pending") {
      const cueMatch = WEBVTT_CUE_LINE.exec(line);

      if (cueMatch?.groups !== undefined) {
        const startRaw = cueMatch.groups["start"];
        const endRaw = cueMatch.groups["end"];
        const sep = cueMatch.groups["sep"] ?? " --> ";
        const settings = cueMatch.groups["settings"] ?? "";

        if (startRaw !== undefined && endRaw !== undefined) {
          const startMs = parseWebVttTimestampMs(startRaw);
          const endMs = parseWebVttTimestampMs(endRaw);

          if (startMs !== undefined && endMs !== undefined) {
            block = "cue";
            const nextStart = transformTimeMs(startMs, transform);
            const nextEnd = Math.max(nextStart, transformTimeMs(endMs, transform));

            return `${formatWebVttTimestampMs(nextStart)}${sep}${formatWebVttTimestampMs(nextEnd)}${settings}${eol}`;
          }
        }
      }

      // Otherwise this line is a cue identifier preceding the timing line.
      return rawLine;
    }

    // Inside cue payload: rewrite any WebVTT inline cue timestamp tags `<HH:MM:SS.mmm>`.
    if (line.includes("<")) {
      const updated = line.replaceAll(WEBVTT_INLINE_TIMESTAMP, (whole, timestamp: string) => {
        const parsed = parseWebVttTimestampMs(timestamp);

        return parsed === undefined
          ? whole
          : `<${formatWebVttTimestampMs(transformTimeMs(parsed, transform))}>`;
      });

      return `${updated}${eol}`;
    }

    return rawLine;
  });

  return rewritten.join("\n");
};

/**
 * Whether subtitle cue text consists solely of non-dialogue SDH descriptors (such as `[music]`,
 * `(laughter)`, or `♪ ... ♪` musical lines) once WebVTT/ASS formatting tags are stripped.
 */
export const isNonDialogueSdhCue = (text: string): boolean => {
  const withoutTags = text
    .replace(/<[^>]*>/gu, " ")
    .replace(/\{[^}]*\}/gu, " ")
    .replace(/\\[nNh]/gu, "\n");

  const spokenLines = withoutTags
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !/[♪♫]/u.test(line))
    .map((line) => line.replace(/\[[^\]]*\]|\([^)]*\)/gu, " ").trim());

  return !spokenLines.some((line) => /[\p{L}\p{N}]/u.test(line));
};

/** Options for parsing cue intervals from subtitle text. */
export interface ParseCueIntervalsOptions {
  /** When true, omits cues whose payload is purely non-dialogue SDH text. */
  readonly excludeNonDialogue?: boolean;
  /** Optional upper timeline bound in ms; cues starting at or past this bound are ignored. */
  readonly maxTimelineMs?: number;
}

/**
 * Extracts cue `[startMs, endMs]` intervals from a WebVTT document, ignoring `NOTE`, `STYLE`,
 * `REGION`, and header blocks.
 */
export const parseWebVttCueIntervals = (
  vtt: string,
  options: ParseCueIntervalsOptions = {},
): ReadonlyArray<SubtitleCueInterval> => {
  const intervals: Array<SubtitleCueInterval> = [];
  const lines = vtt.split("\n");
  const excludeNonDialogue = options.excludeNonDialogue === true;

  const maxTimelineMs =
    options.maxTimelineMs !== undefined && Number.isFinite(options.maxTimelineMs)
      ? Math.max(0, options.maxTimelineMs)
      : undefined;

  let block: BlockKind = "header";
  let pendingCue: SubtitleCueInterval | undefined;
  let cueLines: Array<string> = [];

  const flushCue = () => {
    if (pendingCue === undefined) return;

    if (!excludeNonDialogue || !isNonDialogueSdhCue(cueLines.join("\n"))) {
      intervals.push(pendingCue);
    }

    pendingCue = undefined;
    cueLines = [];
  };

  for (const rawLine of lines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

    if (line.trim() === "") {
      flushCue();
      block = "none";
      continue;
    }

    if (block === "header") continue;

    if (block === "none") {
      if (
        line === "NOTE" ||
        line.startsWith("NOTE ") ||
        line.startsWith("NOTE\t") ||
        line === "STYLE" ||
        line === "REGION"
      ) {
        block = "skipped";
        continue;
      }

      block = "pending";
    }

    if (block === "skipped") continue;

    if (block === "cue") {
      cueLines.push(line);
      continue;
    }

    const cueMatch = WEBVTT_CUE_LINE.exec(line);

    if (cueMatch?.groups !== undefined) {
      const startRaw = cueMatch.groups["start"];
      const endRaw = cueMatch.groups["end"];

      if (startRaw !== undefined && endRaw !== undefined) {
        const startMs = parseWebVttTimestampMs(startRaw);
        const rawEndMs = parseWebVttTimestampMs(endRaw);

        if (startMs !== undefined && rawEndMs !== undefined && rawEndMs > startMs) {
          if (maxTimelineMs !== undefined && startMs >= maxTimelineMs) {
            block = "skipped";
            continue;
          }

          const endMs = maxTimelineMs === undefined ? rawEndMs : Math.min(rawEndMs, maxTimelineMs);

          if (endMs > startMs) {
            pendingCue = { startMs, endMs };
            cueLines = [];
          }

          block = "cue";
        }
      }
    }
  }

  flushCue();

  return intervals;
};

/**
 * Splits an ASS `Dialogue:` payload into `columns` comma-separated fields where the final field
 * (typically `Text`) retains any embedded commas.
 */
const splitAssFields = (payload: string, columns: number): Array<string> | undefined => {
  const fields: Array<string> = [];
  let cursor = 0;

  for (let index = 0; index < columns - 1; index += 1) {
    const comma = payload.indexOf(",", cursor);

    if (comma === -1) return undefined;

    fields.push(payload.slice(cursor, comma));
    cursor = comma + 1;
  }

  fields.push(payload.slice(cursor));

  return fields;
};

const transformFromOrigin = (
  ms: number,
  transform: Pick<TimingTransform, "offsetMs" | "rateScale">,
  originMs: number,
): number => {
  if (originMs === 0) return transformTimeMs(ms, transform);

  const relative = Math.max(0, ms - originMs);

  return Math.max(0, originMs + transformTimeMs(relative, transform));
};

/**
 * Applies a non-destructive timeline transform to every `Dialogue:` event in an ASS script while
 * leaving `[Script Info]`, `[V4+ Styles]`, `[Fonts]`, `Comment:` lines, override tags, and line
 * endings intact.
 *
 * When a track is already on a container's non-zero start clock (`originMs !== 0`), scaling is
 * applied relative to `originMs` so `rateScale` never scales the container start offset itself.
 * An optional `shiftMs` shifts transformed timestamps onto a target clock (such as a negative or
 * positive container `startSeconds`) after transforming at `originMs`, clamping results to `>= 0`.
 */
export const applyAssTransform = (
  ass: string,
  transform: Pick<TimingTransform, "offsetMs" | "rateScale"> | undefined,
  originMs = 0,
  shiftMs = 0,
): string => {
  const safeOriginMs = Number.isFinite(originMs) ? originMs : 0;
  const safeShiftMs = Number.isFinite(shiftMs) ? shiftMs : 0;
  const hasTransform = transform !== undefined && !isIdentityTimingTransform(transform);

  if (!hasTransform && safeShiftMs === 0) return ass;

  const lines = ass.split("\n");
  let inEvents = false;
  let startIndex = 1;
  let endIndex = 2;
  let columnCount = 10;

  const rewritten = lines.map((rawLine) => {
    const hasCr = rawLine.endsWith("\r");
    const line = hasCr ? rawLine.slice(0, -1) : rawLine;
    const eol = hasCr ? "\r" : "";
    const trimmed = line.trim();

    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      inEvents = trimmed.toLowerCase() === "[events]";

      return rawLine;
    }

    if (!inEvents) return rawLine;

    if (/^format:/iu.test(trimmed)) {
      const formatFields = trimmed
        .slice(trimmed.indexOf(":") + 1)
        .split(",")
        .map((field) => field.trim().toLowerCase());

      const nextStart = formatFields.indexOf("start");
      const nextEnd = formatFields.indexOf("end");

      if (nextStart !== -1 && nextEnd !== -1) {
        startIndex = nextStart;
        endIndex = nextEnd;
        columnCount = formatFields.length;
      }

      return rawLine;
    }

    const dialogueMatch = /^(?<prefix>[ \t]*Dialogue:[ \t]*)(?<payload>.*)$/iu.exec(line);

    if (dialogueMatch?.groups === undefined) return rawLine;

    const prefix = dialogueMatch.groups["prefix"];
    const payload = dialogueMatch.groups["payload"];

    if (prefix === undefined || payload === undefined) return rawLine;

    const fields = splitAssFields(payload, columnCount);

    if (fields === undefined) return rawLine;

    const startRaw = fields[startIndex];
    const endRaw = fields[endIndex];

    if (startRaw === undefined || endRaw === undefined) return rawLine;

    const startMs = parseAssTimestampMs(startRaw);
    const endMs = parseAssTimestampMs(endRaw);

    if (startMs === undefined || endMs === undefined) return rawLine;

    const transformedStart = hasTransform
      ? transformFromOrigin(startMs, transform, safeOriginMs)
      : startMs;

    const transformedEnd = hasTransform
      ? Math.max(transformedStart, transformFromOrigin(endMs, transform, safeOriginMs))
      : endMs;

    const nextStart = Math.max(0, transformedStart + safeShiftMs);
    const nextEnd = Math.max(nextStart, transformedEnd + safeShiftMs);

    fields[startIndex] = formatAssTimestampMs(nextStart);
    fields[endIndex] = formatAssTimestampMs(nextEnd);

    return `${prefix}${fields.join(",")}${eol}`;
  });

  return rewritten.join("\n");
};

/**
 * Extracts `[startMs, endMs]` intervals from `Dialogue:` lines in an ASS script, optionally
 * subtracting `originMs` to convert container timestamps to 0-based timeline milliseconds.
 */
export const parseAssDialogueIntervals = (
  ass: string,
  originMs = 0,
  options: ParseCueIntervalsOptions = {},
): ReadonlyArray<SubtitleCueInterval> => {
  const intervals: Array<SubtitleCueInterval> = [];
  const lines = ass.split("\n");
  const safeOriginMs = Number.isFinite(originMs) ? Math.round(originMs) : 0;
  const excludeNonDialogue = options.excludeNonDialogue === true;

  const maxTimelineMs =
    options.maxTimelineMs !== undefined && Number.isFinite(options.maxTimelineMs)
      ? Math.max(0, options.maxTimelineMs)
      : undefined;

  let inEvents = false;
  let startIndex = 1;
  let endIndex = 2;
  let textIndex = 9;
  let columnCount = 10;

  for (const rawLine of lines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const trimmed = line.trim();

    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      inEvents = trimmed.toLowerCase() === "[events]";
      continue;
    }

    if (!inEvents) continue;

    if (/^format:/iu.test(trimmed)) {
      const formatFields = trimmed
        .slice(trimmed.indexOf(":") + 1)
        .split(",")
        .map((field) => field.trim().toLowerCase());

      const nextStart = formatFields.indexOf("start");
      const nextEnd = formatFields.indexOf("end");
      const nextText = formatFields.indexOf("text");

      if (nextStart !== -1 && nextEnd !== -1) {
        startIndex = nextStart;
        endIndex = nextEnd;
        columnCount = formatFields.length;
        textIndex = nextText !== -1 ? nextText : columnCount - 1;
      }

      continue;
    }

    const dialogueMatch = /^[ \t]*Dialogue:[ \t]*(?<payload>.*)$/iu.exec(line);
    const payload = dialogueMatch?.groups?.["payload"];

    if (payload === undefined) continue;

    const fields = splitAssFields(payload, columnCount);

    if (fields === undefined) continue;

    const startRaw = fields[startIndex];
    const endRaw = fields[endIndex];

    if (startRaw === undefined || endRaw === undefined) continue;

    const rawStart = parseAssTimestampMs(startRaw);
    const rawEnd = parseAssTimestampMs(endRaw);

    if (rawStart === undefined || rawEnd === undefined) continue;

    if (excludeNonDialogue) {
      const text = fields[textIndex];

      if (text !== undefined && isNonDialogueSdhCue(text)) continue;
    }

    const startMs = Math.max(0, rawStart - safeOriginMs);
    const rawEndShifted = Math.max(0, rawEnd - safeOriginMs);

    if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(rawEndShifted)) continue;

    if (maxTimelineMs !== undefined && startMs >= maxTimelineMs) continue;

    const endMs =
      maxTimelineMs === undefined ? rawEndShifted : Math.min(rawEndShifted, maxTimelineMs);

    if (endMs > startMs) intervals.push({ startMs, endMs });
  }

  return intervals;
};
