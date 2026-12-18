import type { MediaSegment } from "@lar-media/contracts/segments";

/** Allow one second of rounding drift between the source runtime and our probe. */
export const sameRuntime = (sourceMs: number, durationMs: number): boolean =>
  Math.abs(sourceMs - durationMs) <= 1000;

/** Translate a source interval. A gap after credits can contain a scene, so keep it playable. */
export const marker = (
  source: "jellyfin" | "plex",
  type: string,
  startMs: number,
  endMs: number,
  durationMs: number,
  final?: boolean,
): ReadonlyArray<MediaSegment> => {
  const kind = type.toLowerCase();
  const interval = { source, startMs, endMs, confidence: 0.95 };

  if (kind === "credits" || kind === "outro") {
    return [{ ...interval, kind: "credits", final: final ?? sameRuntime(endMs, durationMs) }];
  }

  return kind === "intro" || kind === "recap" || kind === "preview" || kind === "commercial"
    ? [{ ...interval, kind }]
    : [];
};
