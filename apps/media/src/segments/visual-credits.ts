import type { MediaSegment } from "@lar-media/contracts/segments";

/** Fixed dimensions of the grayscale samples. The text thresholds count strokes at this scale. */
export const SAMPLE_WIDTH = 256;

/** Height of a grayscale sample. */
export const SAMPLE_HEIGHT = 144;

/** Cadence of the decoded source frames used to confirm credit boundaries. */
export const STEP_MS = 500;

const PIXELS = SAMPLE_WIDTH * SAMPLE_HEIGHT;

interface Frame {
  readonly atMs: number;
  readonly kind: "blank" | "text" | "scene";
  readonly cut: boolean;
  readonly scrolling: boolean;
  readonly heldLine: boolean;
}

// Compare adjacent row brightness profiles. A roll moves most lines up by the same distance.
// Demand a much closer fit than leaving them in place, so still cards cannot look like a roll.
const rollsUp = (before: Uint32Array, after: Uint32Array): boolean => {
  const difference = (shift: number) => {
    let delta = 0;

    for (let y = 0; y < SAMPLE_HEIGHT - 20; y++) {
      delta += Math.abs((before[y + shift] ?? 0) - (after[y] ?? 0));
    }

    return delta;
  };

  const still = difference(0);

  if (still < 5000) return false;

  for (let shift = 1; shift <= 20; shift++) {
    if (difference(shift) < still * 0.4) return true;
  }

  return false;
};

const measure = (pixels: Uint8Array, previous: Uint8Array | undefined) => {
  const rows = new Uint32Array(SAMPLE_HEIGHT);
  let black = 0;
  let dark = 0;
  let ink = 0;
  let changed = 0;
  let widest = 0;
  let delta = 0;
  let textRows = 0;
  let emptyRows = 0;
  let first = SAMPLE_HEIGHT;
  let last = 0;

  for (let y = 0; y < SAMPLE_HEIGHT; y++) {
    let strokes = 0;
    let brightness = 0;
    let bright = false;
    let left = SAMPLE_WIDTH;

    for (let x = 0; x < SAMPLE_WIDTH; x++) {
      const i = y * SAMPLE_WIDTH + x;
      const value = pixels[i] ?? 0;

      if (value < 4) black++;

      if (value < 32) dark++;

      if (value >= 80) {
        left = Math.min(left, x);
        widest = Math.max(widest, x - left);

        if (!bright) strokes++;
        ink++;
        brightness += value;
      }

      bright = value >= 80;

      if (bright !== (previous?.[i] ?? 0) >= 80) changed++;

      delta += Math.abs(value - (previous?.[i] ?? value));
    }

    rows[y] = brightness;

    // Letter strokes concentrate in bands with dark rows between them. Long continuous
    // highlights and subtitles confined to the bottom quarter lack that pattern.
    if (brightness === 0) emptyRows++;

    if (strokes >= 6) {
      first = Math.min(first, y);
      last = y;
      textRows++;
    }
  }

  // Night scenes can have rows of bright windows. Require a near-black
  // background behind the strokes, even when most of the picture is dim.
  const text =
    black > PIXELS * 0.65 &&
    dark > PIXELS * 0.72 &&
    ink >= 60 &&
    emptyRows >= SAMPLE_HEIGHT * 0.15 &&
    textRows >= 4 &&
    first < SAMPLE_HEIGHT * 0.75 &&
    last > SAMPLE_HEIGHT * 0.25;

  const blank = dark >= PIXELS * 0.999 && ink === 0;
  const kind: Frame["kind"] = text ? "text" : blank ? "blank" : "scene";

  const heldLine = text && widest >= SAMPLE_WIDTH * 0.6 && changed < ink * 0.35;

  return { rows, kind, cut: delta > PIXELS * 24, heldLine };
};

/** Yield whole frames so the worker can share the event loop with playback during a long decode. */
export function* sampleFrames(
  bytes: Uint8Array,
  startMs: number,
  intervalMs: number,
): Generator<Frame> {
  let previous: Uint8Array | undefined;
  let profile: Uint32Array | undefined;

  for (let offset = 0; offset + PIXELS <= bytes.length; offset += PIXELS) {
    const pixels = bytes.subarray(offset, offset + PIXELS);
    const { rows, kind, cut, heldLine } = measure(pixels, previous);

    const scrolling =
      intervalMs === STEP_MS && kind === "text" && profile !== undefined && rollsUp(profile, rows);

    yield { atMs: startMs + (offset / PIXELS) * intervalMs, kind, cut, scrolling, heldLine };
    profile = kind === "text" ? rows : undefined;
    previous = pixels;
  }
}

interface Window {
  readonly startMs: number;
  readonly endMs: number;
}

/**
 * Seek 20 seconds to either side of likely credits. Include the space between consecutive
 * thumbnails to catch short scenes. Bound full decoding to the last twelve minutes of candidates.
 */
export const candidateWindows = (
  samples: readonly Frame[],
  durationMs: number,
  stingerHint: boolean,
): Window[] => {
  const windows: Window[] = [];
  let budgetMs = 12 * 60_000;

  // Catalog tags can warrant a closer look between the last few thumbnails. Only
  // decoded frames can establish a boundary, even when a tag names a scene.
  if (stingerHint) {
    const endWindowMs = Math.min(120_000, Math.ceil(durationMs / 4));
    windows.push({ startMs: durationMs - endWindowMs, endMs: durationMs });
    budgetMs -= endWindowMs;
  }

  for (const frame of samples.toReversed()) {
    if (frame.kind !== "text") continue;

    const next = windows.at(-1);
    const startMs = Math.max(0, frame.atMs - 20_000);
    const endMs = Math.min(durationMs, frame.atMs + 20_000);
    const extraMs = Math.min(endMs, next?.startMs ?? endMs) - startMs;

    if (extraMs <= 0) continue;

    if (extraMs > budgetMs) break;

    budgetMs -= extraMs;

    if (next !== undefined && next.startMs <= endMs) {
      windows[windows.length - 1] = { startMs, endMs: next.endMs };
    } else {
      windows.push({ startMs, endMs });
    }
  }

  return windows.toReversed();
};

/**
 * Leave a scene's opening intact by ending on the last confirmed text frame. Only short black
 * fades can connect cards. A still card alone lacks the motion evidence for automatic skipping.
 */
export const creditRuns = (frames: readonly Frame[], durationMs: number): MediaSegment[] => {
  const segments: MediaSegment[] = [];
  let first: Frame | undefined;
  let last: Frame | undefined;
  let rolling = 0;
  let text = 0;
  let heldMs = 0;
  let possibleEpilogue = false;

  const finish = (throughMs: number) => {
    if (first === undefined || last === undefined) return;

    const final = throughMs >= durationMs && durationMs - last.atMs <= 2000;
    const endMs = final ? durationMs : last.atMs;

    if (endMs - first.atMs >= 8000 && text * STEP_MS >= (endMs - first.atMs) * 0.7) {
      segments.push({
        kind: "credits",
        source: "visual",
        startMs: first.atMs,
        endMs,
        final,
        confidence: possibleEpilogue ? 0.45 : rolling >= text * 0.6 && first.cut ? 0.92 : 0.72,
      });
    }

    first = undefined;
    last = undefined;
    rolling = 0;
    text = 0;
    possibleEpilogue = false;
  };

  for (const frame of frames) {
    if (frame.kind === "scene" || (last !== undefined && frame.atMs - last.atMs > 2000)) {
      finish(frame.atMs);
    }

    // A wide line held for reading can tell the rest of the story. Keep the
    // candidate available to editors without offering a skip to viewers.
    heldMs = frame.heldLine ? heldMs + STEP_MS : 0;

    if (heldMs >= 6000) possibleEpilogue = true;

    if (frame.kind === "text") {
      first ??= frame;
      last = frame;
      text++;

      if (frame.scrolling) rolling++;
    }
  }

  finish((frames.at(-1)?.atMs ?? 0) + STEP_MS);

  return segments;
};
