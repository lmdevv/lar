import { MAX_SEGMENTS, MIN_SEGMENT_MS, type MediaSegment } from "@lar-media/contracts/segments";

/** A timed signal on the playback timeline. Subtitle text stays in the parser. */
export interface Cue {
  readonly startMs: number;
  readonly endMs: number;
  readonly role: "dialogue" | "recap" | "preview" | "opening" | "ending" | "karaoke" | "insert";
}

const timestamp = (value: string): number => {
  const match = /^(\d{1,3}):([0-5]\d):([0-5]\d)\.(\d{2})$/u.exec(value);

  if (match === null) return Number.NaN;

  return (
    Number(match[1]) * 3_600_000 +
    Number(match[2]) * 60_000 +
    Number(match[3]) * 1000 +
    Number(match[4]) * 10
  );
};

const roleOf = (labels: string, payload: string): Cue["role"] | undefined => {
  const style = labels
    .replaceAll(/([a-z])([A-Z])/gu, "$1 $2")
    .replaceAll(/(OP|ED)([A-Z][a-z])/gu, "$1 $2")
    .replaceAll(/[^a-z]+/giu, " ");

  if (/\b(?:op|opening)\b/iu.test(style)) return "opening";

  if (/\b(?:ed|ending)\b/iu.test(style)) return "ending";

  if (/\\k[fo]?\d/iu.test(payload) || /\bkaraoke\b/iu.test(style)) return "karaoke";

  const text = payload
    .replaceAll(/\{[^}]{0,255}\}/gu, "")
    .replaceAll(/\\[Nnh]/gu, " ")
    .replace(/^\s*(?:\[[^\]]{1,48}\](?=\s*\S)|narrator:)\s*/iu, "")
    .replace(/([a-z])([A-Z])/gu, "$1 $2")
    .trim();

  if (
    /^(?:\[|\()?(?:(?:previously|last time) on\b|previously(?:[.:…]|$)|in (?:the )?previous episode\b|anteriormente e[mn]\b|précédemment dans\b|bisher bei\b|前回の)/iu.test(
      text,
    )
  )
    return "recap";

  if (
    /^(?:\[|\()?(?:next time on\b|(?:on |in )?(?:the )?next episode(?: of\b|[.!:…]|$)|en el próximo episodio\b|次回予告)/iu.test(
      text,
    )
  )
    return "preview";

  if (/^[♪♫♬]|^(?:\[.*\]|\(.*\))$/u.test(text) || !/[\p{L}\p{N}]/u.test(text)) return undefined;

  return "dialogue";
};

/** Read the fixed ASS/SSA event order emitted by ffmpeg, including commas in the payload. */
export const parseAss = (script: string, durationMs: number, offsetMs = 0): ReadonlyArray<Cue> => {
  const cues: Array<Cue> = [];

  for (const match of script.matchAll(/^Dialogue:[^\r\n]{1,4096}$/gimu)) {
    const [, start = "", end = "", style = "", name = "", , , , effect = "", ...parts] =
      match[0].split(",");

    const startMs = timestamp(start.trim()) - offsetMs;
    const endMs = timestamp(end.trim()) - offsetMs;

    if (!(endMs > startMs && startMs >= 0 && startMs < durationMs && parts.length > 0)) continue;

    // "Ed" is a common speaker name. Only the style and effect describe a song.
    const role = /insert/iu.test([style, name, effect].join(" "))
      ? "insert"
      : roleOf([style, effect].join(" "), parts.join(","));

    if (role !== undefined) cues.push({ startMs, endMs: Math.min(endMs, durationMs), role });

    if (cues.length > 12_500) return [];
  }

  return cues.toSorted((a, b) => a.startMs - b.startMs);
};

const isSpeech = (cue: Cue) =>
  cue.role === "dialogue" || cue.role === "recap" || cue.role === "preview";

const themes = (track: ReadonlyArray<Cue>, durationMs: number): ReadonlyArray<MediaSegment> => {
  const found: Array<MediaSegment> = [];

  for (let i = 0; i < track.length; i++) {
    const cue = track[i];

    if (cue === undefined || isSpeech(cue) || cue.role === "insert") continue;

    const { startMs, role } = cue;
    let { endMs } = cue;
    let count = 1;
    let next = track[i + 1];

    while (next !== undefined && next.role === role && next.startMs <= endMs + 10_000) {
      endMs = Math.max(next.endMs, endMs);
      count++;
      i++;
      next = track[i + 1];
    }

    const span = endMs - startMs;
    const explicit = role !== "karaoke";

    if (span < (explicit ? 20_000 : 45_000) || span > 180_000 || (!explicit && count < 4)) continue;

    if (next !== undefined && next.startMs < endMs) continue;

    const common = {
      startMs,
      endMs,
      confidence: explicit ? 0.92 : 0.68,
      source: "subtitle",
    } as const;

    if (role !== "ending" && startMs < Math.min(360_000, durationMs * 0.25)) {
      found.push({ ...common, kind: "intro" });
    } else if (role !== "opening" && startMs > durationMs * 0.7 && durationMs - endMs < 300_000) {
      found.push({
        ...common,
        kind: "credits",
        final: next === undefined && durationMs - endMs <= 1000,
      });
    }

    if (found.length >= MAX_SEGMENTS) break;
  }

  return found;
};

const recap = (
  speech: ReadonlyArray<Cue>,
  markers: ReadonlyArray<MediaSegment>,
  chapterEndMs: number | undefined,
): MediaSegment | undefined => {
  const first = speech[0];

  if (first?.role !== "recap" || first.startMs > 45_000) return undefined;

  // A cold open can sit between the recap and the title song. A short
  // first chapter containing the recap cue keeps that scene playable.
  const chapter =
    chapterEndMs !== undefined &&
    chapterEndMs > first.endMs &&
    chapterEndMs <= 90_000 &&
    speech.some((cue, index) => index > 0 && cue.endMs <= chapterEndMs)
      ? chapterEndMs
      : Infinity;

  const intro = markers.find(
    (marker) =>
      marker.kind === "intro" &&
      marker.startMs >= first.endMs &&
      marker.startMs - first.startMs <= 90_000,
  );

  const boundary = speech.find((cue, index) => {
    const next = speech[index + 1];

    // A pause straddling the chapter cut is part of that same transition.
    if (next !== undefined && next.startMs >= chapter && chapter - cue.endMs < 4000) return false;

    return index >= 2 && next !== undefined && next.startMs - cue.endMs >= 4000;
  });

  // Dialogue leading into the theme may already be new footage. Only use
  // the theme alone when no further speech follows the opening cue.
  const theme = intro?.startMs ?? Infinity;
  const breakMs = boundary?.endMs ?? Infinity;

  if (chapter === Infinity && breakMs >= theme && (speech[1]?.startMs ?? Infinity) < theme)
    return undefined;

  const endMs = Math.min(chapter, breakMs, theme);

  if (endMs - first.startMs < 12_000 || endMs - first.startMs > 90_000) return undefined;

  return { kind: "recap", source: "subtitle", confidence: 0.74, startMs: first.startMs, endMs };
};

const preview = (speech: ReadonlyArray<Cue>, durationMs: number): MediaSegment | undefined => {
  const start = speech.findIndex(
    (cue) =>
      cue.role === "preview" && cue.startMs >= Math.max(durationMs * 0.8, durationMs - 120_000),
  );

  const first = speech[start];

  if (first === undefined) return undefined;

  let endMs = first.endMs;

  for (const cue of speech.slice(start + 1)) {
    if (cue.startMs - endMs > 10_000) break;

    endMs = Math.max(endMs, cue.endMs);
  }

  if (endMs === first.endMs || endMs - first.startMs < 5000) return undefined;

  return {
    kind: "preview",
    source: "subtitle",
    confidence: 0.73,
    startMs: first.startMs,
    endMs,
  };
};

const protectScenes = (
  markers: ReadonlyArray<MediaSegment>,
  speech: ReadonlyArray<Cue>,
  durationMs: number,
  activity: ReadonlyArray<Cue>,
): ReadonlyArray<MediaSegment> => {
  const late = Math.max(durationMs * 0.8, durationMs - 600_000);

  const protectedMarkers = markers.map((marker): MediaSegment => {
    if (marker.kind !== "credits" || marker.source === "manual") return marker;

    const returnCue = speech.find((cue, index) => {
      const previous = speech[index - 1];

      return (
        cue.startMs >= marker.startMs + MIN_SEGMENT_MS + 2000 &&
        cue.startMs >= late &&
        (cue.role === "preview" || cue.startMs - (previous?.endMs ?? marker.startMs) >= 60_000)
      );
    });

    if (returnCue === undefined) return marker;

    const endMs = Math.min(marker.endMs, returnCue.startMs - 2000);

    if (!marker.final && endMs === marker.endMs) return marker;

    return {
      ...marker,
      endMs,
      source: "subtitle",
      confidence: Math.min(marker.confidence, 0.8),
      final: false,
    };
  });

  if (protectedMarkers.some((marker) => marker.kind === "credits")) return protectedMarkers;

  // Without another source, require sustained dialogue on both sides.
  for (const [index, cue] of speech.entries()) {
    const earlier = speech[index - 4];
    const previous = speech[index - 1];
    const next = speech[index + 1];

    if (earlier === undefined || previous === undefined || next === undefined) continue;

    if (previous.endMs < late || previous.endMs - earlier.startMs > 30_000) continue;

    if (cue.startMs - previous.endMs < 60_000 || next.startMs - cue.startMs > 12_000) continue;

    // A translation can omit a scene or leave an insert song untranslated.
    if (activity.some((event) => event.startMs < cue.startMs && event.endMs > previous.endMs))
      continue;

    protectedMarkers.push({
      kind: "credits",
      source: "subtitle",
      confidence: 0.5,
      final: false,
      startMs: previous.endMs,
      endMs: cue.startMs - 2000,
    });
    break;
  }

  return protectedMarkers;
};

/** Only episodes have stingers and anime theme songs. Any file can have a scene during credits. */
export const subtitleCandidates = (
  tracks: ReadonlyArray<ReadonlyArray<Cue>>,
  durationMs: number,
  episode: boolean,
  candidates: ReadonlyArray<MediaSegment>,
  chapterEndMs?: number,
): ReadonlyArray<MediaSegment> => {
  const speech = tracks.map((track) => track.filter(isSpeech));

  const activity = tracks.flatMap((track) =>
    track.filter((cue) => isSpeech(cue) || cue.role === "insert"),
  );

  const found = [...candidates];

  if (episode) {
    for (const track of tracks) found.push(...themes(track, durationMs));

    for (const cues of speech) {
      const opening = recap(cues, found, chapterEndMs);
      const teaser = preview(cues, durationMs);

      if (opening !== undefined) found.push(opening);

      if (teaser !== undefined) found.push(teaser);
    }
  }

  return speech.reduce<ReadonlyArray<MediaSegment>>(
    (markers, cues) => protectScenes(markers, cues, durationMs, activity),
    found,
  );
};
