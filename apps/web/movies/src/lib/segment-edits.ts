import {
  MAX_SEGMENTS,
  MAX_SUPPRESSED,
  MIN_SEGMENT_MS,
  validInterval,
  validIntroSeed,
} from "@lar-media/contracts/segments";
import type { MediaSegment, SegmentKind } from "@lar-media/contracts/segments";
import type { PlatformSdk } from "@lar-media/sdk/promise";

type Commands = PlatformSdk["movies"]["segments"];

type Edit = Parameters<Commands["edit"]>[0];

type Interval = Edit["suppressed"][number];

type Manual = Edit["segments"][number];

export type SegmentFile = Awaited<ReturnType<Commands["get"]>>;

export interface SegmentDraft {
  readonly kind: SegmentKind;
  readonly start: string;
  readonly end: string;
  readonly final: boolean;
  readonly seed: boolean;
}

type Change =
  | {
      readonly action: "save";
      readonly draft: SegmentDraft;
      readonly original: MediaSegment | null;
    }
  | { readonly action: "remove"; readonly original: MediaSegment }
  | { readonly action: "restore"; readonly original: Interval };

type Plan =
  | { readonly error: string }
  | { readonly changes: Pick<Edit, "segments" | "suppressed" | "seed"> };

export const sameRange = (left: Interval, right: Interval): boolean =>
  left.kind === right.kind && left.startMs === right.startMs && left.endMs === right.endMs;

export const segmentKindLabel = (
  segment: Pick<MediaSegment, "kind"> & { readonly final?: boolean },
): string =>
  segment.kind === "credits" && segment.final === true
    ? "Final credits"
    : `${segment.kind.charAt(0).toUpperCase()}${segment.kind.slice(1)}`;

export const segmentDotClass = (kind: SegmentKind): string => {
  if (kind === "intro") return "bg-segment-intro";

  if (kind === "credits") return "bg-segment-credits";

  return "bg-text/60";
};

export const kindPillTone = (kind: SegmentKind): string => {
  if (kind === "intro") return "bg-segment-intro/18 text-segment-intro hover:bg-segment-intro/25";

  if (kind === "credits") {
    return "bg-segment-credits/18 text-segment-credits hover:bg-segment-credits/25";
  }

  return "bg-text/12 text-text hover:bg-text/18";
};

export const segmentOrigin = (segment: MediaSegment, seed: boolean): string => {
  if (segment.source === "manual") {
    return seed && segment.kind === "intro" ? "Manual · Season example" : "Manual";
  }

  return `${segment.source} · ${Math.round(segment.confidence * 100)}%`;
};

const interval = ({ kind, startMs, endMs }: Interval): Interval => ({ kind, startMs, endMs });

const manual = (segment: MediaSegment): Manual => {
  const { kind, startMs, endMs } = segment;

  return kind === "credits"
    ? { kind, startMs, endMs, final: segment.final }
    : { kind, startMs, endMs };
};

const parseFracMs = (frac: string | undefined): number =>
  frac === undefined ? 0 : Number(frac.padEnd(3, "0"));

export const parseSegmentMs = (value: string): number | null => {
  const trimmed = value.trim();

  if (trimmed === "") return null;

  const hms = /^(\d+):([0-5]\d):([0-5]\d)(?:\.(\d{1,3}))?$/u.exec(trimmed);

  if (hms !== null) {
    return (
      (Number(hms[1]) * 3600 + Number(hms[2]) * 60 + Number(hms[3])) * 1000 + parseFracMs(hms[4])
    );
  }

  const msMatch = /^(\d+):([0-5]\d)(?:\.(\d{1,3}))?$/u.exec(trimmed);

  if (msMatch !== null) {
    return (Number(msMatch[1]) * 60 + Number(msMatch[2])) * 1000 + parseFracMs(msMatch[3]);
  }

  const sec = /^(\d+)(?:\.(\d{1,3}))?$/u.exec(trimmed);

  if (sec !== null) return Number(sec[1]) * 1000 + parseFracMs(sec[2]);

  return null;
};

export const formatSegmentInput = (ms: number): string => {
  const clamped = Math.max(0, Math.round(ms));
  const totalSeconds = Math.floor(clamped / 1000);
  const remainderMs = clamped % 1000;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const base =
    hours > 0
      ? `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
      : `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;

  if (remainderMs === 0) return base;

  const frac = String(remainderMs).padStart(3, "0").replace(/0+$/u, "");

  return `${base}.${frac}`;
};

export const segmentRange = (segment: Pick<Interval, "startMs" | "endMs">): string =>
  `${formatSegmentInput(segment.startMs)} – ${formatSegmentInput(segment.endMs)}`;

const millis = (value: string): number => parseSegmentMs(value) ?? Number.NaN;

/**
 * Make one revision-checked replacement from the editor's snapshot. Correcting an automatic
 * detection suppresses its original range so a scan cannot put it back beside the correction.
 */
export const planSegmentEdit = (
  file: Pick<SegmentFile, "durationMs" | "segments" | "suppressed" | "seed">,
  change: Change,
): Plan => {
  const segments: Array<Manual> = [];

  const suppressed = file.suppressed.filter(
    (row) => change.action !== "restore" || !sameRange(row, change.original),
  );

  for (const row of file.segments) {
    if (
      change.action !== "restore" &&
      change.original !== null &&
      sameRange(row, change.original)
    ) {
      if (row.source !== "manual") suppressed.push(interval(row));
    } else if (row.source === "manual") segments.push(manual(row));
  }

  if (suppressed.length > MAX_SUPPRESSED)
    return { error: "Allow a hidden range again before hiding another." };

  let seed = file.seed && segments.some((row) => row.kind === "intro");

  if (change.action === "save") {
    const { draft } = change;
    const { kind } = draft;
    const startMs = millis(draft.start);
    const endMs = kind === "credits" && draft.final ? file.durationMs : millis(draft.end);

    if (!validInterval({ startMs, endMs }, file.durationMs, MIN_SEGMENT_MS)) {
      return {
        error:
          "Choose a range longer than two seconds within the file. Use up to three decimal places.",
      };
    }

    if (segments.length >= MAX_SEGMENTS)
      return { error: `A file can have up to ${MAX_SEGMENTS} manual segments.` };

    if (segments.some((row) => row.startMs < endMs && row.endMs > startMs)) {
      return { error: "This range overlaps another manual segment." };
    }

    if (kind === "credits" && !draft.final && endMs === file.durationMs) {
      return { error: "End before the last frame or mark these as final credits." };
    }

    if (kind === "intro") {
      if (segments.some((row) => row.kind === "intro"))
        return { error: "Edit the existing intro first." };

      if (draft.seed && !validIntroSeed({ startMs, endMs }, file.durationMs)) {
        return {
          error:
            "A season example needs at least eight seconds within the first quarter of the episode and the first ten minutes.",
        };
      }

      seed = draft.seed;
    }

    segments.push(
      kind === "credits" ? { kind, startMs, endMs, final: draft.final } : { kind, startMs, endMs },
    );
  }

  return { changes: { segments, suppressed, seed } };
};
