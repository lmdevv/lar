export const ALL_SUBTITLE_LANGUAGES_CODE = "";

export const MAX_RECENT_SUBTITLE_LANGUAGES = 8;

export const DEFAULT_SUBTITLE_PILL_LANGUAGES: ReadonlyArray<string> = [
  "en",
  "es",
  "fr",
  "pt",
  "ja",
];

export interface SubtitleLanguage {
  readonly code: string;
  readonly name: string;
  readonly nativeName: string;
}

export interface SubtitleLanguagePill {
  readonly code: string;
  readonly name: string;
  readonly nativeName: string | null;
}

export interface PersonalizedSubtitleLanguagePillsParams {
  readonly recent: ReadonlyArray<string>;
  readonly saved?: ReadonlyArray<string>;
  readonly query: string;
  readonly limit?: number;
}

export type ResolvedSubtitleLanguage =
  | { readonly ok: true; readonly code: string }
  | { readonly ok: false; readonly message: string };

const INVALID_LANGUAGE_MESSAGE =
  "Choose a language from the list, or leave blank for all languages.";

const ISO_LANGUAGE_CODE = /^[a-z]{2,3}(-[a-z]{2})?$/u;

const DEFAULT_PILL_LIMIT = 6;

const ALL_LANGUAGES_PILL: SubtitleLanguagePill = {
  code: ALL_SUBTITLE_LANGUAGES_CODE,
  name: "All languages",
  nativeName: null,
};

/** Static catalog sorted by English name; Hermes on iOS has no `Intl.DisplayNames`. */
export const SUBTITLE_LANGUAGES: ReadonlyArray<SubtitleLanguage> = [
  { code: "ar", name: "Arabic", nativeName: "العربية" },
  { code: "pt-br", name: "Brazilian Portuguese", nativeName: "português (Brasil)" },
  { code: "bg", name: "Bulgarian", nativeName: "български" },
  { code: "ca", name: "Catalan", nativeName: "català" },
  { code: "zh", name: "Chinese", nativeName: "中文" },
  { code: "zh-cn", name: "Chinese (China)", nativeName: "中文（中国）" },
  { code: "zh-tw", name: "Chinese (Taiwan)", nativeName: "中文（台灣）" },
  { code: "hr", name: "Croatian", nativeName: "hrvatski" },
  { code: "cs", name: "Czech", nativeName: "čeština" },
  { code: "da", name: "Danish", nativeName: "dansk" },
  { code: "nl", name: "Dutch", nativeName: "Nederlands" },
  { code: "en", name: "English", nativeName: "English" },
  { code: "et", name: "Estonian", nativeName: "eesti" },
  { code: "pt-pt", name: "European Portuguese", nativeName: "português europeu" },
  { code: "fi", name: "Finnish", nativeName: "suomi" },
  { code: "fr", name: "French", nativeName: "français" },
  { code: "de", name: "German", nativeName: "Deutsch" },
  { code: "el", name: "Greek", nativeName: "Ελληνικά" },
  { code: "he", name: "Hebrew", nativeName: "עברית" },
  { code: "hi", name: "Hindi", nativeName: "हिन्दी" },
  { code: "hu", name: "Hungarian", nativeName: "magyar" },
  { code: "is", name: "Icelandic", nativeName: "íslenska" },
  { code: "id", name: "Indonesian", nativeName: "Indonesia" },
  { code: "it", name: "Italian", nativeName: "italiano" },
  { code: "ja", name: "Japanese", nativeName: "日本語" },
  { code: "ko", name: "Korean", nativeName: "한국어" },
  { code: "lv", name: "Latvian", nativeName: "latviešu" },
  { code: "lt", name: "Lithuanian", nativeName: "lietuvių" },
  { code: "ms", name: "Malay", nativeName: "Melayu" },
  { code: "no", name: "Norwegian", nativeName: "norsk" },
  { code: "nb", name: "Norwegian Bokmål", nativeName: "norsk bokmål" },
  { code: "fa", name: "Persian", nativeName: "فارسی" },
  { code: "pl", name: "Polish", nativeName: "polski" },
  { code: "pt", name: "Portuguese", nativeName: "português" },
  { code: "ro", name: "Romanian", nativeName: "română" },
  { code: "ru", name: "Russian", nativeName: "русский" },
  { code: "sr", name: "Serbian", nativeName: "српски" },
  { code: "sk", name: "Slovak", nativeName: "slovenčina" },
  { code: "sl", name: "Slovenian", nativeName: "slovenščina" },
  { code: "es", name: "Spanish", nativeName: "español" },
  { code: "sv", name: "Swedish", nativeName: "svenska" },
  { code: "th", name: "Thai", nativeName: "ไทย" },
  { code: "tr", name: "Turkish", nativeName: "Türkçe" },
  { code: "uk", name: "Ukrainian", nativeName: "українська" },
  { code: "vi", name: "Vietnamese", nativeName: "Tiếng Việt" },
];

const normalizeText = (value: string): string =>
  value
    .normalize("NFD")
    .replaceAll(/\p{Mn}/gu, "")
    .trim()
    .toLowerCase()
    .replaceAll(/\s+/gu, " ");

interface IndexedSubtitleLanguage {
  readonly language: SubtitleLanguage;
  readonly fields: readonly [code: string, name: string, nativeName: string];
}

const INDEXED_LANGUAGES: ReadonlyArray<IndexedSubtitleLanguage> = SUBTITLE_LANGUAGES.map(
  (language) => ({
    language,
    fields: [
      normalizeText(language.code),
      normalizeText(language.name),
      normalizeText(language.nativeName),
    ],
  }),
);

const LANGUAGE_BY_CODE: ReadonlyMap<string, SubtitleLanguage> = new Map(
  SUBTITLE_LANGUAGES.map((language) => [language.code, language]),
);

const normalizeLanguageCode = (code: string): string | null => {
  const normalized = code.trim().toLowerCase();

  return ISO_LANGUAGE_CODE.test(normalized) ? normalized : null;
};

const collectUniqueLanguageCodes = (
  sources: ReadonlyArray<ReadonlyArray<string>>,
  limit: number,
): ReadonlyArray<string> => {
  if (limit <= 0) return [];

  const result: Array<string> = [];
  const seen = new Set<string>();

  for (const source of sources) {
    for (const candidate of source) {
      if (result.length >= limit) return result;

      const normalized = normalizeLanguageCode(candidate);

      if (normalized === null || seen.has(normalized)) continue;

      seen.add(normalized);
      result.push(normalized);
    }
  }

  return result;
};

export const subtitleLanguageName = (code: string): string => {
  const trimmed = code.trim();

  if (trimmed === "") return "All languages";

  return LANGUAGE_BY_CODE.get(trimmed.toLowerCase())?.name ?? trimmed.toUpperCase();
};

const pillFromLanguage = (language: SubtitleLanguage): SubtitleLanguagePill => ({
  code: language.code,
  name: language.name,
  nativeName:
    language.nativeName.toLowerCase() === language.name.toLowerCase() ? null : language.nativeName,
});

const pillForCode = (code: string): SubtitleLanguagePill => {
  const known = LANGUAGE_BY_CODE.get(code);

  return known !== undefined
    ? pillFromLanguage(known)
    : { code, name: subtitleLanguageName(code), nativeName: null };
};

const rankSubtitleLanguages = (normalized: string) => {
  const exact: Array<SubtitleLanguage> = [];
  const prefix: Array<SubtitleLanguage> = [];
  const substring: Array<SubtitleLanguage> = [];

  for (const { language, fields } of INDEXED_LANGUAGES) {
    if (fields.some((field) => field === normalized)) {
      exact.push(language);
    } else if (fields.some((field) => field.startsWith(normalized))) {
      prefix.push(language);
    } else if (fields.some((field) => field.includes(normalized))) {
      substring.push(language);
    }
  }

  return { exact, prefix, substring };
};

export const recordRecentSubtitleLanguage = (
  recent: ReadonlyArray<string>,
  code: string,
  max: number = MAX_RECENT_SUBTITLE_LANGUAGES,
): ReadonlyArray<string> =>
  collectUniqueLanguageCodes([[code], recent], Math.max(0, Math.floor(max)));

/** Blank queries end with `"All languages"` inside `limit` so it stays reachable. */
export const personalizedSubtitleLanguagePills = (
  params: PersonalizedSubtitleLanguagePillsParams,
): ReadonlyArray<SubtitleLanguagePill> => {
  const limit = Math.max(0, Math.floor(params.limit ?? DEFAULT_PILL_LIMIT));

  if (limit === 0) return [];

  const normalizedQuery = normalizeText(params.query);

  if (normalizedQuery === "") {
    if (limit === 1) return [ALL_LANGUAGES_PILL];

    const codes = collectUniqueLanguageCodes(
      [params.recent, params.saved ?? [], DEFAULT_SUBTITLE_PILL_LANGUAGES],
      limit - 1,
    );

    return [...codes.map(pillForCode), ALL_LANGUAGES_PILL];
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

/** Exact catalog codes, exact names, and valid ISO codes take priority over ranked name matches. */
export const resolveSubtitleLanguage = (input: string): ResolvedSubtitleLanguage => {
  const trimmedLower = input.trim().toLowerCase();
  const normalized = normalizeText(input);

  if (normalized === "" || normalized === "all" || normalized === "all languages") {
    return { ok: true, code: ALL_SUBTITLE_LANGUAGES_CODE };
  }

  const byCode = LANGUAGE_BY_CODE.get(trimmedLower);

  if (byCode !== undefined) return { ok: true, code: byCode.code };

  const exactName = INDEXED_LANGUAGES.find(
    ({ fields }) => fields[1] === normalized || fields[2] === normalized,
  );

  if (exactName !== undefined) return { ok: true, code: exactName.language.code };

  if (ISO_LANGUAGE_CODE.test(trimmedLower)) return { ok: true, code: trimmedLower };

  if (normalized.length >= 2) {
    const { exact, prefix, substring } = rankSubtitleLanguages(normalized);
    const match = exact[0] ?? prefix[0] ?? substring[0];

    if (match !== undefined) return { ok: true, code: match.code };
  }

  return { ok: false, message: INVALID_LANGUAGE_MESSAGE };
};

/** Hides low-level schema and regex validation text behind a user-facing language prompt. */
export const friendlySubtitleError = (cause: unknown): string => {
  const message = cause instanceof Error ? cause.message.trim() : "";

  if (message.includes("RegExp") || message.includes("Invalid arguments for subtitles.search")) {
    return INVALID_LANGUAGE_MESSAGE;
  }

  return message !== "" ? message : "Could not update subtitles.";
};
