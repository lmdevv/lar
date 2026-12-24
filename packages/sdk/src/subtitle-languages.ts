/**
 * Curated subtitle language catalog, search filtering, free-form input resolution, and
 * user-facing error formatting for OpenSubtitles searches and downloads.
 */

/** Empty filter code meaning "search across all subtitle languages". */
export const ALL_SUBTITLE_LANGUAGES_CODE = "";

/** Maximum number of recently used subtitle search languages kept per person. */
export const MAX_RECENT_SUBTITLE_LANGUAGES = 8;

/** Default subtitle language codes shown as quick pills when a viewer has no recent history. */
export const DEFAULT_SUBTITLE_PILL_LANGUAGES: ReadonlyArray<string> = [
  "en",
  "es",
  "fr",
  "pt",
  "ja",
];

/** A subtitle language option with its ISO code, English name, and native display name. */
export interface SubtitleLanguage {
  readonly code: string;
  readonly name: string;
  readonly nativeName: string;
}

/** A selectable subtitle language pill with its ISO code (`""` for all), English name, and optional native name. */
export interface SubtitleLanguagePill {
  readonly code: string;
  readonly name: string;
  readonly nativeName: string | null;
}

/** Inputs used to build personalized subtitle search language pills. */
export interface PersonalizedSubtitleLanguagePillsParams {
  /** Recently used subtitle language codes, most recent first. */
  readonly recent: ReadonlyArray<string>;
  /** Subtitle language codes already saved on the current media file. */
  readonly saved?: ReadonlyArray<string>;
  /** Current search query typed into the language filter input. */
  readonly query: string;
  /** Maximum number of pills to return (defaults to 6). */
  readonly limit?: number;
}

/** Result of resolving a free-form subtitle language query or code. */
export type ResolvedSubtitleLanguage =
  | { readonly ok: true; readonly code: string }
  | { readonly ok: false; readonly message: string };

const INVALID_LANGUAGE_MESSAGE =
  "Choose a language from the list, or leave blank for all languages.";

const ISO_LANGUAGE_CODE = /^[a-z]{2,3}(-[a-z]{2})?$/u;

const CURATED_LANGUAGE_CODES: ReadonlyArray<string> = [
  "ar",
  "bg",
  "ca",
  "cs",
  "da",
  "de",
  "el",
  "en",
  "es",
  "et",
  "fa",
  "fi",
  "fr",
  "he",
  "hi",
  "hr",
  "hu",
  "id",
  "is",
  "it",
  "ja",
  "ko",
  "lt",
  "lv",
  "ms",
  "nb",
  "nl",
  "no",
  "pl",
  "pt",
  "pt-br",
  "pt-pt",
  "ro",
  "ru",
  "sk",
  "sl",
  "sr",
  "sv",
  "th",
  "tr",
  "uk",
  "vi",
  "zh",
  "zh-cn",
  "zh-tw",
];

const displayNameFor = (locale: string, code: string): string | undefined => {
  try {
    const value = new Intl.DisplayNames([locale], { type: "language", fallback: "none" }).of(code);

    return value !== undefined && value.trim() !== "" ? value : undefined;
  } catch {
    return undefined;
  }
};

const englishDisplayNames = (() => {
  try {
    return new Intl.DisplayNames(["en"], { type: "language", fallback: "none" });
  } catch {
    return null;
  }
})();

const englishNameFor = (code: string): string | undefined => {
  if (englishDisplayNames === null) return undefined;

  try {
    const value = englishDisplayNames.of(code);

    return value !== undefined && value.trim() !== "" ? value : undefined;
  } catch {
    return undefined;
  }
};

const normalizeText = (value: string): string =>
  value
    .normalize("NFD")
    .replaceAll(/\p{Mn}/gu, "")
    .trim()
    .toLowerCase()
    .replaceAll(/\s+/gu, " ");

interface IndexedSubtitleLanguage {
  readonly language: SubtitleLanguage;
  readonly normalizedCode: string;
  readonly normalizedName: string;
  readonly normalizedNativeName: string;
}

const buildSubtitleLanguages = (): ReadonlyArray<SubtitleLanguage> =>
  CURATED_LANGUAGE_CODES.map((code): SubtitleLanguage => ({
    code,
    name: englishNameFor(code) ?? code,
    nativeName: displayNameFor(code, code) ?? code,
  })).toSorted((a, b) => a.name.localeCompare(b.name, "en") || a.code.localeCompare(b.code, "en"));

/** Common subtitle languages sorted alphabetically by English display name. */
export const SUBTITLE_LANGUAGES: ReadonlyArray<SubtitleLanguage> = buildSubtitleLanguages();

const INDEXED_LANGUAGES: ReadonlyArray<IndexedSubtitleLanguage> = SUBTITLE_LANGUAGES.map(
  (language) => ({
    language,
    normalizedCode: normalizeText(language.code),
    normalizedName: normalizeText(language.name),
    normalizedNativeName: normalizeText(language.nativeName),
  }),
);

const LANGUAGE_BY_CODE: ReadonlyMap<string, SubtitleLanguage> = new Map(
  SUBTITLE_LANGUAGES.map((language) => [language.code, language]),
);

/**
 * Return the English display name for a subtitle language code, `"All languages"` for an empty
 * code, or the upper-cased code when unknown.
 */
export const subtitleLanguageName = (code: string): string => {
  const trimmed = code.trim();

  if (trimmed === "") return "All languages";

  const normalized = trimmed.toLowerCase();
  const known = LANGUAGE_BY_CODE.get(normalized);

  if (known !== undefined) return known.name;

  return englishNameFor(normalized) ?? trimmed.toUpperCase();
};

const DEFAULT_PILL_LIMIT = 6;

const ALL_LANGUAGES_PILL: SubtitleLanguagePill = {
  code: ALL_SUBTITLE_LANGUAGES_CODE,
  name: "All languages",
  nativeName: null,
};

const normalizeLanguageCode = (code: string): string | null => {
  const normalized = code.trim().toLowerCase();

  return ISO_LANGUAGE_CODE.test(normalized) ? normalized : null;
};

const pillFromLanguage = (language: SubtitleLanguage): SubtitleLanguagePill => ({
  code: language.code,
  name: language.name,
  nativeName:
    language.nativeName.toLowerCase() === language.name.toLowerCase() ? null : language.nativeName,
});

const pillForCode = (code: string): SubtitleLanguagePill => {
  const known = LANGUAGE_BY_CODE.get(code);

  if (known !== undefined) return pillFromLanguage(known);

  const name = subtitleLanguageName(code);
  const native = displayNameFor(code, code);

  return {
    code,
    name,
    nativeName: native === undefined || native.toLowerCase() === name.toLowerCase() ? null : native,
  };
};

const rankSubtitleLanguages = (normalized: string) => {
  const exact: Array<SubtitleLanguage> = [];
  const prefix: Array<SubtitleLanguage> = [];
  const substring: Array<SubtitleLanguage> = [];

  for (const entry of INDEXED_LANGUAGES) {
    if (
      entry.normalizedCode === normalized ||
      entry.normalizedName === normalized ||
      entry.normalizedNativeName === normalized
    ) {
      exact.push(entry.language);
    } else if (
      entry.normalizedCode.startsWith(normalized) ||
      entry.normalizedName.startsWith(normalized) ||
      entry.normalizedNativeName.startsWith(normalized)
    ) {
      prefix.push(entry.language);
    } else if (
      entry.normalizedCode.includes(normalized) ||
      entry.normalizedName.includes(normalized) ||
      entry.normalizedNativeName.includes(normalized)
    ) {
      substring.push(entry.language);
    }
  }

  return { exact, prefix, substring };
};

/**
 * Filter `SUBTITLE_LANGUAGES` using accent- and case-insensitive matching against code, English
 * name, and native name, ranked by exact matches, then prefix matches, then substring matches.
 */
export const filterSubtitleLanguages = (query: string): ReadonlyArray<SubtitleLanguage> => {
  const normalized = normalizeText(query);

  if (normalized === "") return SUBTITLE_LANGUAGES;

  const { exact, prefix, substring } = rankSubtitleLanguages(normalized);

  return [...exact, ...prefix, ...substring];
};

/**
 * Record `code` as the most recently used subtitle language: trims and lowercases valid ISO codes,
 * places `code` at index 0, deduplicates case-insensitively, and caps the list at `max` entries.
 * Empty or invalid codes are ignored.
 */
export const recordRecentSubtitleLanguage = (
  recent: ReadonlyArray<string>,
  code: string,
  max: number = MAX_RECENT_SUBTITLE_LANGUAGES,
): ReadonlyArray<string> => {
  const limit = Math.max(0, Math.floor(max));

  if (limit === 0) return [];

  const ordered: Array<string> = [];
  const seen = new Set<string>();

  const push = (candidate: string): void => {
    const normalized = normalizeLanguageCode(candidate);

    if (normalized === null || seen.has(normalized)) return;

    seen.add(normalized);
    ordered.push(normalized);
  };

  push(code);

  for (const existing of recent) {
    if (ordered.length >= limit) break;
    push(existing);
  }

  return ordered.slice(0, limit);
};

/**
 * Build personalized subtitle search language pills.
 *
 * When `query` is blank, returns up to `limit` (default 6) pills ordered by recent languages,
 * languages already saved on the file, and `DEFAULT_SUBTITLE_PILL_LANGUAGES`, ending with
 * `"All languages"` (`code: ""`) inside the cap so it is always reachable. When `query` is
 * non-empty, returns up to `limit` matching languages ranked by exact, prefix, and substring
 * matches, including `"All languages"` when `"all languages"` matches the normalized query.
 */
export const personalizedSubtitleLanguagePills = (
  params: PersonalizedSubtitleLanguagePillsParams,
): ReadonlyArray<SubtitleLanguagePill> => {
  const limit = Math.max(0, Math.floor(params.limit ?? DEFAULT_PILL_LIMIT));

  if (limit === 0) return [];

  const normalizedQuery = normalizeText(params.query);

  if (normalizedQuery === "") {
    if (limit === 1) return [ALL_LANGUAGES_PILL];

    const languageCap = limit - 1;
    const pills: Array<SubtitleLanguagePill> = [];
    const seen = new Set<string>();

    const addCodes = (codes: ReadonlyArray<string>): void => {
      for (const candidate of codes) {
        if (pills.length >= languageCap) return;

        const normalized = normalizeLanguageCode(candidate);

        if (normalized === null || seen.has(normalized)) continue;

        seen.add(normalized);
        pills.push(pillForCode(normalized));
      }
    };

    addCodes(params.recent);

    if (params.saved !== undefined) addCodes(params.saved);

    addCodes(DEFAULT_SUBTITLE_PILL_LANGUAGES);

    return [...pills, ALL_LANGUAGES_PILL];
  }

  const { exact, prefix, substring } = rankSubtitleLanguages(normalizedQuery);
  const exactPills = exact.map(pillFromLanguage);
  const prefixPills = prefix.map(pillFromLanguage);
  const substringPills = substring.map(pillFromLanguage);

  if (normalizedQuery === "all" || normalizedQuery === "all languages") {
    exactPills.unshift(ALL_LANGUAGES_PILL);
  } else if ("all languages".startsWith(normalizedQuery)) {
    prefixPills.push(ALL_LANGUAGES_PILL);
  } else if ("all languages".includes(normalizedQuery)) {
    substringPills.push(ALL_LANGUAGES_PILL);
  }

  return [...exactPills, ...prefixPills, ...substringPills].slice(0, limit);
};

/**
 * Resolve a free-form language name, native name, or ISO code into a normalized subtitle filter
 * code (`""` for all languages), or a user-facing validation message.
 */
export const resolveSubtitleLanguage = (input: string): ResolvedSubtitleLanguage => {
  const trimmedLower = input.trim().toLowerCase();
  const normalized = normalizeText(input);

  if (normalized === "" || normalized === "all" || normalized === "all languages") {
    return { ok: true, code: ALL_SUBTITLE_LANGUAGES_CODE };
  }

  const byCode = LANGUAGE_BY_CODE.get(trimmedLower);

  if (byCode !== undefined) return { ok: true, code: byCode.code };

  const exactName = INDEXED_LANGUAGES.find(
    (entry) => entry.normalizedName === normalized || entry.normalizedNativeName === normalized,
  );

  if (exactName !== undefined) return { ok: true, code: exactName.language.code };

  if (ISO_LANGUAGE_CODE.test(trimmedLower)) return { ok: true, code: trimmedLower };

  if (normalized.length >= 2) {
    const prefixMatches = INDEXED_LANGUAGES.filter(
      (entry) =>
        entry.normalizedName.startsWith(normalized) ||
        entry.normalizedNativeName.startsWith(normalized),
    );

    if (prefixMatches.length === 1 && prefixMatches[0] !== undefined) {
      return { ok: true, code: prefixMatches[0].language.code };
    }
  }

  return { ok: false, message: INVALID_LANGUAGE_MESSAGE };
};

/**
 * Format an error thrown while searching, downloading, or removing subtitles without leaking
 * low-level schema or regular-expression validation text.
 */
export const friendlySubtitleError = (cause: unknown): string => {
  const message = cause instanceof Error ? cause.message.trim() : "";

  if (message.includes("RegExp") || message.includes("Invalid arguments for subtitles.search")) {
    return INVALID_LANGUAGE_MESSAGE;
  }

  return message !== "" ? message : "Could not update subtitles.";
};
