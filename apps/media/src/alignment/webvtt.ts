/** A single WebVTT subtitle cue with its raw payload and cue settings preserved. */
export interface WebVttCue {
  readonly id: string | null;
  readonly startMs: number;
  readonly endMs: number;
  readonly settings: string;
  readonly payload: string;
}

/** A parsed WebVTT document: header/preamble blocks plus timed cues. */
export interface WebVttDocument {
  readonly preamble: ReadonlyArray<string>;
  readonly cues: ReadonlyArray<WebVttCue>;
}

const CUE_TIME = /^(?:(\d+):)?([0-5]\d):([0-5]\d)[.,](\d{1,3})$/u;

const CUE_TIMING = /^\s*(\S+)\s+-->\s+(\S+)(.*)$/u;

const PREAMBLE_HEAD = /^(?:WEBVTT|NOTE|STYLE|REGION)(?:[ \t]|$)/u;

/** Parses a WebVTT/SRT timestamp (`HH:MM:SS.mmm` or `MM:SS.mmm`) into milliseconds. */
const parseWebVttTimeMs = (value: string): number | null => {
  const match = CUE_TIME.exec(value);

  if (match === null) return null;
  const [, hours = "0", minutes = "0", seconds = "0", fraction = "0"] = match;

  return (
    Number(hours) * 3_600_000 +
    Number(minutes) * 60_000 +
    Number(seconds) * 1000 +
    Number(fraction.padEnd(3, "0"))
  );
};

/** Formats a non-negative millisecond offset as `HH:MM:SS.mmm`. */
const formatWebVttTimeMs = (ms: number): string => {
  const clamped = Math.max(0, Math.round(ms));
  const hours = Math.floor(clamped / 3_600_000);
  const minutes = Math.floor((clamped % 3_600_000) / 60_000);
  const seconds = Math.floor((clamped % 60_000) / 1000);
  const millis = clamped % 1000;

  return (
    `${String(hours).padStart(2, "0")}:` +
    `${String(minutes).padStart(2, "0")}:` +
    `${String(seconds).padStart(2, "0")}.` +
    String(millis).padStart(3, "0")
  );
};

/**
 * Parses a WebVTT string into its header/preamble blocks and timed cues, keeping cue identifiers,
 * cue settings, markup, and SDH annotations verbatim.
 */
export const parseWebVtt = (text: string): WebVttDocument => {
  const normalized = text.replace(/^\uFEFF/u, "").replaceAll(/\r\n|\r/gu, "\n");
  const blocks: Array<Array<string>> = [[]];

  for (const line of normalized.split("\n")) {
    if (line.trim() === "") {
      if ((blocks.at(-1)?.length ?? 0) > 0) blocks.push([]);
    } else {
      blocks.at(-1)?.push(line);
    }
  }

  const preamble: Array<string> = [];
  const cues: Array<WebVttCue> = [];

  for (const block of blocks) {
    if (block.length === 0) continue;

    const timingAt = block.findIndex((line) => line.includes("-->"));

    if (timingAt === -1) {
      if (cues.length === 0 && PREAMBLE_HEAD.test(block[0] ?? "")) {
        preamble.push(block.join("\n"));
      }

      continue;
    }

    if (timingAt > 1) continue;

    const timing = CUE_TIMING.exec(block[timingAt] ?? "");

    if (timing === null) continue;

    const startMs = parseWebVttTimeMs(timing[1] ?? "");
    const endMs = parseWebVttTimeMs(timing[2] ?? "");

    if (startMs === null || endMs === null) continue;

    const payload = block.slice(timingAt + 1).join("\n");

    if (payload.trim() === "") continue;

    cues.push({
      id: timingAt === 1 ? (block[0] ?? null) : null,
      startMs,
      endMs: Math.max(startMs, endMs),
      settings: (timing[3] ?? "").trim(),
      payload,
    });
  }

  return { preamble: preamble.length > 0 ? preamble : ["WEBVTT"], cues };
};

/** Serializes a `WebVttDocument` back into canonical WebVTT text. */
export const serializeWebVtt = (doc: WebVttDocument): string => {
  const parts: Array<string> = doc.preamble.length > 0 ? [...doc.preamble] : ["WEBVTT"];

  for (const cue of doc.cues) {
    const lines: Array<string> = [];

    if (cue.id !== null) lines.push(cue.id);
    const timing = `${formatWebVttTimeMs(cue.startMs)} --> ${formatWebVttTimeMs(cue.endMs)}`;
    lines.push(cue.settings === "" ? timing : `${timing} ${cue.settings}`);
    lines.push(cue.payload);
    parts.push(lines.join("\n"));
  }

  return `${parts.join("\n\n")}\n`;
};
