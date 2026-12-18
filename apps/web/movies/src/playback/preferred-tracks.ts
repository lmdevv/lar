import type { NegotiateResponse } from "@lar-media/contracts/media-playback";

import type { AudioStream } from "@/lib/catalog";

/** Preferred track languages from the signed-in person's synced settings (`core.settings.get`). */
export interface TrackPreferences {
  /** Preferred ISO 639-1 audio language code, or null to keep the file's default audio track. */
  readonly audioLanguage: string | null;
  /** Preferred ISO 639-1 subtitle language code, or null to leave subtitles off. */
  readonly subtitleLanguage: string | null;
}

/** Explicit ISO 639-2 / regional aliases mapped to ISO 639-1 codes used by synced settings. */
const LANGUAGE_ALIASES: ReadonlyMap<string, string> = new Map([
  ["eng", "en"],
  ["spa", "es"],
  ["fre", "fr"],
  ["fra", "fr"],
  ["ger", "de"],
  ["deu", "de"],
  ["ita", "it"],
  ["por", "pt"],
  ["dut", "nl"],
  ["nld", "nl"],
  ["swe", "sv"],
  ["nor", "no"],
  ["nob", "no"],
  ["nno", "no"],
  ["nb", "no"],
  ["nn", "no"],
  ["dan", "da"],
  ["fin", "fi"],
  ["pol", "pl"],
  ["cze", "cs"],
  ["ces", "cs"],
  ["hun", "hu"],
  ["rum", "ro"],
  ["ron", "ro"],
  ["gre", "el"],
  ["ell", "el"],
  ["tur", "tr"],
  ["rus", "ru"],
  ["ukr", "uk"],
  ["ara", "ar"],
  ["heb", "he"],
  ["iw", "he"],
  ["hin", "hi"],
  ["tha", "th"],
  ["vie", "vi"],
  ["ind", "id"],
  ["in", "id"],
  ["jpn", "ja"],
  ["kor", "ko"],
  ["chi", "zh"],
  ["zho", "zh"],
]);

const baseLanguageCode = (tag: string | null | undefined): string | null => {
  if (tag === null || tag === undefined) return null;

  const base = tag.trim().toLowerCase().split(/[-_]/u)[0] ?? "";

  if (base === "" || base === "und") return null;

  const mapped = LANGUAGE_ALIASES.get(base);

  if (mapped !== undefined) return mapped;

  try {
    const normalized = new Intl.Locale(base).language.toLowerCase();

    return LANGUAGE_ALIASES.get(normalized) ?? normalized;
  } catch {
    return base;
  }
};

/**
 * Whether a media track tagged `tag` (`eng`, `en`, `en-US`) matches the ISO 639-1 language `code`
 * (`en`), so the player can pick preferred audio and subtitle tracks.
 */
export const isLanguage = (tag: string | null | undefined, code: string): boolean => {
  const target = baseLanguageCode(code);

  return target !== null && baseLanguageCode(tag) === target;
};

const DESCRIPTION = /audio description|descriptive/iu;

const DESCRIPTION_ABBREVIATION = /\bAD\b/u;

const isAudioDescription = (title: string | null): boolean =>
  title !== null && (DESCRIPTION.test(title) || DESCRIPTION_ABBREVIATION.test(title));

const best = <A>(items: ReadonlyArray<A>, score: (item: A) => number): A | null =>
  items.reduce<A | null>(
    (chosen, item) => (chosen === null || score(item) > score(chosen) ? item : chosen),
    null,
  );

/**
 * Picks the preferred audio stream index for `audioLanguage` among a file's audio tracks, or null
 * to keep the stream's default. Prefers plain dialogue tracks over audio description, and default
 * tracks among ties.
 */
export const preferredAudioStreamIndex = (
  audioLanguage: string | null,
  audio: ReadonlyArray<Pick<AudioStream, "index" | "language" | "title" | "default">>,
): number | null => {
  if (audioLanguage === null) return null;

  const choices = audio.filter((track) => isLanguage(track.language, audioLanguage));

  const picked = best(
    choices,
    (track) => (!isAudioDescription(track.title) ? 2 : 0) + (track.default ? 1 : 0),
  );

  return picked?.index ?? null;
};

type NegotiatedSubtitle = NegotiateResponse["subtitles"][number];

/** The preferred subtitle track selected from a negotiated stream. */
export type PreferredSubtitle = Pick<NegotiatedSubtitle, "id" | "kind">;

/**
 * Picks the preferred subtitle track for `subtitleLanguage` among a stream's selectable subtitles,
 * or null when subtitles are off or no matching track exists. Ignores forced tracks, prefers non-SDH
 * over SDH, and prefers text tracks over bitmap tracks that require burn-in.
 */
export const preferredSubtitleTrack = (
  subtitleLanguage: string | null,
  subtitles: ReadonlyArray<
    Pick<NegotiatedSubtitle, "id" | "language" | "forced" | "hearingImpaired" | "kind" | "url">
  >,
): PreferredSubtitle | null => {
  if (subtitleLanguage === null) return null;

  const choices = subtitles.filter(
    (track) =>
      !track.forced &&
      (track.kind === "bitmap" || track.url !== undefined) &&
      isLanguage(track.language, subtitleLanguage),
  );

  const picked = best(
    choices,
    (track) => (!track.hearingImpaired ? 2 : 0) + (track.kind === "text" ? 1 : 0),
  );

  return picked === null ? null : { id: picked.id, kind: picked.kind };
};
