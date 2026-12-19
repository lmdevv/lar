import type { MediaSegment } from "./models/segments";

export type { MediaSegment };

/** The viewer action a segment offers. */
export type SegmentKind = MediaSegment["kind"];

/** Only credits carry a final flag. The other kinds share one wire shape. */
export const ordinaryKinds = ["intro", "recap", "preview", "commercial"] as const;

/** Evidence accepted by the command, media service and catalog schemas. */
export const segmentSources = [
  "chapter",
  "plex",
  "jellyfin",
  "audio",
  "subtitle",
  "visual",
  "manual",
] as const;

/** Local detections are replaced together by the worker. */
export const detectedSegment = ({ source }: MediaSegment): boolean =>
  source === "audio" || source === "visual" || source === "subtitle";

/** The per-file limit keeps the resolved timeline within the catalog's document budget. */
export const MAX_SEGMENTS = 12;

/** Maximum number of hidden intervals retained across scans. */
export const MAX_SUPPRESSED = 24;

type Interval = Pick<MediaSegment, "startMs" | "endMs">;

/** A usable range on this cut, including shorter ranges for suppressions. */
export const validInterval = (
  { startMs, endMs }: Interval,
  durationMs: number,
  minimumMs = 1,
): boolean =>
  Number.isSafeInteger(startMs) &&
  Number.isSafeInteger(endMs) &&
  startMs >= 0 &&
  endMs <= durationMs &&
  endMs - startMs >= minimumMs;

/** A season example must fit inside the fingerprinted head of an episode. */
export const validIntroSeed = ({ startMs, endMs }: Interval, durationMs: number): boolean =>
  endMs - startMs >= 8_000 && endMs <= Math.min(durationMs / 4, 600_000);

const HIDE_BEFORE_END_MS = 2_000;

/** A shorter range would never offer a skip button. */
export const MIN_SEGMENT_MS = HIDE_BEFORE_END_MS + 1;

/** Whether the viewer may act on a marker. Lower scores are editor diagnostics. */
export const visibleSegment = (segment: MediaSegment): boolean =>
  segment.source === "manual" || segment.confidence >= 0.55;

const trusted = (segment: MediaSegment) =>
  segment.source === "manual" || segment.confidence >= 0.85;

const priority = (segment: MediaSegment) => {
  if (segment.source === "manual") return 3;

  if (!visibleSegment(segment)) return 0;

  // A shorter credit block that reveals a scene vetoes a competing skip through it.
  if (segment.kind === "credits" && !segment.final && segment.source !== "audio") return 2;

  return 1;
};

const rank = (a: MediaSegment, b: MediaSegment) =>
  priority(b) - priority(a) ||
  b.confidence - a.confidence ||
  a.endMs - b.endMs ||
  b.startMs - a.startMs ||
  a.kind.localeCompare(b.kind) ||
  a.source.localeCompare(b.source);

const conflicts = (a: MediaSegment, b: MediaSegment) =>
  (a.startMs < b.endMs && b.startMs < a.endMs) || (a.kind === "intro" && b.kind === "intro");

/**
 * Choose whole intervals for one file revision. Never join nearby matches across a gap,
 * which may contain a scene. Replaying a batch produces the same sorted timeline.
 */
export const resolveSegments = (
  candidates: readonly MediaSegment[],
  durationMs: number,
): MediaSegment[] => {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return [];
  const selected: MediaSegment[] = [];

  const checked = candidates.map((segment) =>
    segment.kind === "credits" && segment.final && durationMs - segment.endMs > 1000
      ? { ...segment, final: false }
      : segment,
  );

  for (const segment of checked.toSorted(rank)) {
    const { confidence } = segment;

    if (
      !validInterval(segment, durationMs, MIN_SEGMENT_MS) ||
      !(confidence >= 0 && confidence <= 1) ||
      selected.some((existing) => conflicts(existing, segment))
    ) {
      continue;
    }

    selected.push(segment);

    if (selected.length === MAX_SEGMENTS) break;
  }

  return selected.toSorted((a, b) => a.startMs - b.startMs);
};

/**
 * The file position that can finish playback. If a scene follows the last known
 * credits, wait for the file to end. Absence leaves each caller's fallback in effect.
 */
export const watchedAtMs = (
  segments: readonly MediaSegment[],
  durationMs: number,
): number | undefined => {
  let boundary: number | undefined;

  for (const segment of segments) {
    if (segment.kind !== "credits" || segment.source === "audio" || !visibleSegment(segment))
      continue;

    // A production logo often follows the last frame of a visual roll. A
    // short unknown tail alone cannot require watching to the last frame.
    if (segment.source === "visual" && !segment.final && durationMs - segment.endMs <= 15_000)
      continue;

    if (!segment.final) boundary = durationMs;
    else if (trusted(segment)) boundary = segment.startMs;
  }

  return boundary;
};

/** Credits offer a choice while they play, including before a later scene. */
export const visibleCreditsAt = (segments: readonly MediaSegment[], positionMs: number): boolean =>
  segments.some(
    (segment) =>
      segment.kind === "credits" &&
      visibleSegment(segment) &&
      positionMs >= segment.startMs &&
      positionMs < segment.endMs,
  );

/** Credits never produce a seek target. */
export type SkippableSegment = Exclude<MediaSegment, { kind: "credits" }>;

/** The skip action at this playhead, before the final two seconds of its range. */
export const activeSegment = (
  segments: readonly MediaSegment[],
  positionMs: number,
): SkippableSegment | undefined =>
  segments.find(
    (segment): segment is SkippableSegment =>
      segment.kind !== "credits" &&
      visibleSegment(segment) &&
      positionMs >= segment.startMs &&
      positionMs < segment.endMs - HIDE_BEFORE_END_MS,
  );

const labels = {
  intro: "Skip intro",
  recap: "Skip recap",
  preview: "Skip preview",
  commercial: "Skip commercial",
};

/** Text for the player's skip button. */
export const segmentLabel = (segment: SkippableSegment): string => labels[segment.kind];

/** Synced player choices in display order. Previews are always manual. */
export const skipOptions = [
  {
    key: "skipIntros",
    title: "Skip Intros",
    hint: "On back-to-back episodes, except season premieres.",
  },
  {
    key: "skipRecaps",
    title: "Skip Recaps",
    hint: "If you finished the previous episode in the last 48 hours.",
  },
  { key: "skipCommercials", title: "Skip Commercials", hint: undefined },
] as const;

/** Each automatic action requires explicit opt-in. */
export type SkipSettings = { readonly [Key in (typeof skipOptions)[number]["key"]]?: boolean };

/** Decide a solo skip on entry. Previews always require a deliberate action. */
export const shouldAutoSkip = (
  segment: MediaSegment,
  settings: SkipSettings,
  context: { readonly binge: boolean; readonly recent: boolean },
): boolean => {
  if (!trusted(segment)) return false;

  if (segment.kind === "intro") return settings.skipIntros === true && context.binge;

  if (segment.kind === "recap") return settings.skipRecaps === true && context.recent;

  return segment.kind === "commercial" && settings.skipCommercials === true;
};
