import type { MediaSegment } from "@lar-media/contracts/segments";

/** Fixed dimensions of the grayscale samples. The text thresholds count strokes at this scale. */
export const SAMPLE_WIDTH = 256;

/** Height of a grayscale sample. */
export const SAMPLE_HEIGHT = 144;

/** Cadence of the decoded source frames used to confirm credit boundaries. */
export const STEP_MS = 500;

const PIXELS = SAMPLE_WIDTH * SAMPLE_HEIGHT;

// Leave room for half a minute of cards and up to 15 seconds of logos or a scene.
const LIGHT_CARD_TAIL_MS = 45_000;

interface Frame {
  readonly atMs: number;
  readonly kind: "blank" | "text" | "scene";
  readonly cut: boolean;
  readonly scrolling: boolean;
  readonly heldLine: boolean;
  readonly lightCard: "changed" | "held" | "mixed" | undefined;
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

// An illustration can occupy most of the picture. Compare only short dark strokes in
// rows dense enough for letters, so motion in broad areas of artwork carries little weight.
const lightCard = (pixels: Uint8Array, previous: Uint8Array | undefined): Frame["lightCard"] => {
  let rows = 0;
  let total = 0;
  let retained = 0;

  for (let y = 0; y < SAMPLE_HEIGHT; y++) {
    let strokes = 0;
    let same = 0;
    let width = 0;

    for (let x = 0; x < SAMPLE_WIDTH; x++) {
      const i = y * SAMPLE_WIDTH + x;

      const value = pixels[i] ?? 0;

      if (value < 160) {
        width++;
        continue;
      }

      // A stroke must return to a light background. Shaded line art alone can
      // persist after the names disappear.
      if (width > 0 && width <= 5 && value >= 180) {
        strokes++;

        if ((previous?.[i - 1] ?? 255) < 160) same++;
      }

      width = 0;
    }

    if (strokes >= 5) {
      rows++;
      total += strokes;
      retained += same;
    }
  }

  if (rows < 4) return undefined;

  if (retained >= total * 0.8) return "held";

  return retained <= total * 0.7 ? "changed" : "mixed";
};

const measure = (pixels: Uint8Array, previous: Uint8Array | undefined) => {
  const rows = new Uint32Array(SAMPLE_HEIGHT);
  let black = 0;
  let white = 0;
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

      if (value >= 245) white++;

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

  const card = white >= PIXELS / 3 ? lightCard(pixels, previous) : undefined;

  return { rows, kind, cut: delta > PIXELS * 24, heldLine, card };
};

/** Fixed byte length of one grayscale sample frame. */
export const SAMPLE_FRAME_BYTES = PIXELS;

/** Incremental frame classifier for streaming rawvideo pipes without buffering full windows. */
export const createFrameSampler = (startMs: number, intervalMs: number) => {
  let previous: Uint8Array | undefined;
  let profile: Uint32Array | undefined;
  let index = 0;

  return (pixels: Uint8Array): Frame => {
    const copy = Uint8Array.from(pixels);
    const { rows, kind, cut, heldLine, card } = measure(copy, previous);

    const scrolling =
      intervalMs === STEP_MS && kind === "text" && profile !== undefined && rollsUp(profile, rows);

    const frame: Frame = {
      atMs: startMs + index * intervalMs,
      kind,
      cut,
      scrolling,
      heldLine,
      lightCard: card,
    };

    profile = kind === "text" ? rows : undefined;
    previous = copy;
    index++;

    return frame;
  };
};

/** Evidence from the catalog that guides the search for credit sequences. */
export interface VisualHints {
  readonly stingerHint?: boolean;
  readonly hasCreditChapter?: boolean;
  readonly creditChapterStartMs?: number | undefined;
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
  hints: VisualHints,
): Window[] => {
  const windows: Window[] = [];
  let budgetMs = 12 * 60_000;

  // A long keyframe interval can leave just one sample near the end of a
  // card sequence. Check the whole tail so that sample cannot truncate the skip.
  const light =
    hints.hasCreditChapter !== true &&
    samples.some(
      (frame) => frame.lightCard !== undefined && durationMs - frame.atMs <= LIGHT_CARD_TAIL_MS,
    );

  const hintMs = hints.stingerHint === true ? Math.min(120_000, Math.ceil(durationMs / 4)) : 0;
  const endWindowMs = Math.max(hintMs, light ? Math.min(LIGHT_CARD_TAIL_MS, durationMs) : 0);

  if (endWindowMs > 0) {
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

// Require several replacements that each settle into legible type. A fixed slide never
// changes, while continuous animation rarely holds. Leave the tail for logos or a scene.
const lightCredits = (frames: readonly Frame[], durationMs: number): MediaSegment[] => {
  let first: Frame | undefined;
  let last: Frame | undefined;
  let cards = 0;

  for (const [index, frame] of frames.entries()) {
    if (durationMs - frame.atMs > LIGHT_CARD_TAIL_MS || frame.lightCard === undefined) continue;

    const next = frames[index + 1];

    // Require new lettering to stay put for at least one more sample. A long
    // pause can separate an illustrated story scene from the first actual card.
    if (
      (frame.lightCard === "changed" || frames[index - 1]?.lightCard === undefined) &&
      next?.lightCard === "held"
    ) {
      if (last === undefined || frame.atMs - last.atMs > 5000) {
        first = frame;
        cards = 0;
      }

      last = frame;
      cards++;
    }

    if (next?.lightCard !== undefined) continue;

    if (first !== undefined && last !== undefined && cards >= 5) {
      // Artwork can persist when the names disappear. Limit the final card
      // to two seconds even if the illustration still resembles lettering.
      const endMs = Math.min(frame.atMs, last.atMs + 2000);

      if (endMs - first.atMs >= 8000 && durationMs - endMs <= 15_000) {
        return [
          {
            kind: "credits",
            source: "visual",
            startMs: first.atMs,
            endMs,
            confidence: 0.72,
            final: false,
          },
        ];
      }
    }

    first = undefined;
    last = undefined;
    cards = 0;
  }

  return [];
};

/**
 * Leave a scene's opening intact by ending on the last confirmed text frame. Only short black
 * fades can connect cards. A still card alone lacks the motion evidence for automatic skipping.
 */
export const creditRuns = (
  frames: readonly Frame[],
  durationMs: number,
  hints: VisualHints,
): MediaSegment[] => {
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

  // Illustrated cards alone cannot disprove a named credits chapter.
  if (hints.hasCreditChapter !== true) {
    segments.push(...lightCredits(frames, durationMs));
    segments.sort((a, b) => a.startMs - b.startMs);
  }

  return segments;
};
