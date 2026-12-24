import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  ALL_SUBTITLE_LANGUAGES_CODE,
  DEFAULT_SUBTITLE_PILL_LANGUAGES,
  MAX_RECENT_SUBTITLE_LANGUAGES,
  SUBTITLE_LANGUAGES,
  friendlySubtitleError,
  personalizedSubtitleLanguagePills,
  recordRecentSubtitleLanguage,
  resolveSubtitleLanguage,
  subtitleLanguageName,
} from "./subtitle-languages";

const ISO_LANGUAGE_CODE = /^[a-z]{2,3}(-[a-z]{2})?$/u;

const EXPECTED_INVALID_MESSAGE =
  "Choose a language from the list, or leave blank for all languages.";

describe("SUBTITLE_LANGUAGES", () => {
  it("contains curated ISO codes sorted alphabetically by English display name", () => {
    expect(SUBTITLE_LANGUAGES.length).toBeGreaterThanOrEqual(45);

    const codes = SUBTITLE_LANGUAGES.map((lang) => lang.code);

    expect(new Set(codes).size).toBe(codes.length);

    for (const lang of SUBTITLE_LANGUAGES) {
      expect(lang.code).toMatch(ISO_LANGUAGE_CODE);
      expect(lang.name.trim()).not.toBe("");
      expect(lang.nativeName.trim()).not.toBe("");
    }

    const sorted = SUBTITLE_LANGUAGES.toSorted(
      (a, b) => a.name.localeCompare(b.name, "en") || a.code.localeCompare(b.code, "en"),
    );

    expect(SUBTITLE_LANGUAGES).toStrictEqual(sorted);
  });
});

describe("subtitleLanguageName", () => {
  it("returns static English names, All languages for blank, and upper-case fallback without Intl.DisplayNames", () => {
    const originalDisplayNames = Object.getOwnPropertyDescriptor(Intl, "DisplayNames");

    Object.defineProperty(Intl, "DisplayNames", {
      value: undefined,
      configurable: true,
      writable: true,
    });

    try {
      expect(subtitleLanguageName(ALL_SUBTITLE_LANGUAGES_CODE)).toBe("All languages");
      expect(subtitleLanguageName("   ")).toBe("All languages");
      expect(subtitleLanguageName("en")).toBe("English");
      expect(subtitleLanguageName("ES")).toBe("Spanish");
      expect(subtitleLanguageName("ja")).toBe("Japanese");
      expect(subtitleLanguageName("pt-br")).toBe("Brazilian Portuguese");
      expect(subtitleLanguageName("zh-tw")).toBe("Chinese (Taiwan)");
      expect(subtitleLanguageName("zz")).toBe("ZZ");
      expect(subtitleLanguageName("fr-ca")).toBe("FR-CA");
      expect(subtitleLanguageName("not_valid")).toBe("NOT_VALID");
      expect(resolveSubtitleLanguage("spanish")).toStrictEqual({ ok: true, code: "es" });
    } finally {
      if (originalDisplayNames !== undefined) {
        Object.defineProperty(Intl, "DisplayNames", originalDisplayNames);
      }
    }
  });
});

describe("resolveSubtitleLanguage", () => {
  it("resolves blank, all, names, native names, exact ISO codes, and ranked name matches", () => {
    expect(resolveSubtitleLanguage("")).toStrictEqual({ ok: true, code: "" });
    expect(resolveSubtitleLanguage("   ")).toStrictEqual({ ok: true, code: "" });
    expect(resolveSubtitleLanguage("all")).toStrictEqual({ ok: true, code: "" });
    expect(resolveSubtitleLanguage("All Languages")).toStrictEqual({ ok: true, code: "" });
    expect(resolveSubtitleLanguage("english")).toStrictEqual({ ok: true, code: "en" });
    expect(resolveSubtitleLanguage("español")).toStrictEqual({ ok: true, code: "es" });
    expect(resolveSubtitleLanguage("espanol")).toStrictEqual({ ok: true, code: "es" });
    expect(resolveSubtitleLanguage("PT-BR")).toStrictEqual({ ok: true, code: "pt-br" });
    expect(resolveSubtitleLanguage("fr-CA")).toStrictEqual({ ok: true, code: "fr-ca" });
    expect(resolveSubtitleLanguage("engl")).toStrictEqual({ ok: true, code: "en" });
    expect(resolveSubtitleLanguage("span")).toStrictEqual({ ok: true, code: "es" });
    expect(resolveSubtitleLanguage("japa")).toStrictEqual({ ok: true, code: "ja" });
    expect(resolveSubtitleLanguage("franc")).toStrictEqual({ ok: true, code: "fr" });
    expect(resolveSubtitleLanguage("chin")).toStrictEqual({ ok: true, code: "zh" });
    expect(resolveSubtitleLanguage("日本")).toStrictEqual({ ok: true, code: "ja" });
  });

  it("keeps uncataloged ISO codes verbatim instead of matching substrings of other languages", () => {
    for (const code of ["ta", "ur", "pa", "sw", "eng", "jap"]) {
      expect(resolveSubtitleLanguage(code)).toStrictEqual({ ok: true, code });
    }
  });

  it("rejects single-letter and invalid strings with a friendly message", () => {
    for (const invalid of ["e", "klingon", "123", "en-us-extra", "not a language"]) {
      expect(resolveSubtitleLanguage(invalid)).toStrictEqual({
        ok: false,
        message: EXPECTED_INVALID_MESSAGE,
      });
    }
  });

  it("always resolves every curated language by code, English name, and native name", () => {
    for (const lang of SUBTITLE_LANGUAGES) {
      expect(resolveSubtitleLanguage(lang.code)).toStrictEqual({ ok: true, code: lang.code });
      expect(resolveSubtitleLanguage(lang.name)).toStrictEqual({ ok: true, code: lang.code });
      expect(resolveSubtitleLanguage(lang.nativeName)).toStrictEqual({
        ok: true,
        code: lang.code,
      });
    }
  });

  it("satisfies pattern and idempotence invariants for arbitrary strings", () => {
    fc.assert(
      fc.property(fc.string(), (input) => {
        const resolved = resolveSubtitleLanguage(input);

        if (!resolved.ok) {
          expect(resolved.message).toBe(EXPECTED_INVALID_MESSAGE);

          return;
        }

        expect(resolved.code === "" || ISO_LANGUAGE_CODE.test(resolved.code)).toBe(true);
        expect(resolveSubtitleLanguage(resolved.code)).toStrictEqual(resolved);
      }),
    );
  });

  it("normalizes casing and surrounding whitespace on valid ISO codes", () => {
    const letter = fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz".split(""));

    const asciiCode = fc
      .tuple(
        fc.string({ unit: letter, minLength: 2, maxLength: 3 }),
        fc.option(fc.string({ unit: letter, minLength: 2, maxLength: 2 }), { nil: undefined }),
      )
      .map(([base, region]) => (region === undefined ? base : `${base}-${region}`))
      .filter((code) => code !== "all");

    fc.assert(
      fc.property(asciiCode, fc.boolean(), (code, upper) => {
        const input = `  ${upper ? code.toUpperCase() : code}  `;

        expect(resolveSubtitleLanguage(input)).toStrictEqual({ ok: true, code });
      }),
    );
  });
});

describe("friendlySubtitleError", () => {
  it("hides schema and regex errors behind the friendly language prompt", () => {
    expect(
      friendlySubtitleError(
        new Error(
          'Expected a string matching the RegExp /^[a-z]{2,3}(-[a-z]{2})?$/u, got "english"',
        ),
      ),
    ).toBe(EXPECTED_INVALID_MESSAGE);

    expect(
      friendlySubtitleError(new Error("Invalid arguments for subtitles.search: language")),
    ).toBe(EXPECTED_INVALID_MESSAGE);
  });

  it("preserves ordinary Error messages and falls back for blank or non-Error causes", () => {
    expect(friendlySubtitleError(new Error("OpenSubtitles is disabled on this server."))).toBe(
      "OpenSubtitles is disabled on this server.",
    );
    expect(friendlySubtitleError(new Error("   "))).toBe("Could not update subtitles.");
    expect(friendlySubtitleError("raw string")).toBe("Could not update subtitles.");
    expect(friendlySubtitleError(null)).toBe("Could not update subtitles.");
  });
});

describe("recordRecentSubtitleLanguage", () => {
  it("prepends normalized codes, deduplicates case-insensitively, and caps at max", () => {
    expect(MAX_RECENT_SUBTITLE_LANGUAGES).toBe(8);
    expect(recordRecentSubtitleLanguage([], "  PT-BR ")).toStrictEqual(["pt-br"]);
    expect(recordRecentSubtitleLanguage(["es", "FR", "en"], "fr")).toStrictEqual([
      "fr",
      "es",
      "en",
    ]);
    expect(
      recordRecentSubtitleLanguage(["en", "es", "fr", "de", "it", "ja", "ko", "pt"], "zh-cn"),
    ).toStrictEqual(["zh-cn", "en", "es", "fr", "de", "it", "ja", "ko"]);
    expect(recordRecentSubtitleLanguage(["en", "es", "fr"], "de", 2)).toStrictEqual(["de", "en"]);
    expect(recordRecentSubtitleLanguage(["en", "es"], "fr", 0)).toStrictEqual([]);
  });

  it("ignores empty or invalid codes", () => {
    for (const invalid of ["", "   ", "english", "en-us-extra"]) {
      expect(recordRecentSubtitleLanguage(["en", "es"], invalid)).toStrictEqual(["en", "es"]);
    }
  });

  it("always produces unique, valid lowercase ISO codes within max and is idempotent", () => {
    fc.assert(
      fc.property(
        fc.array(fc.string(), { maxLength: 16 }),
        fc.string(),
        fc.integer({ min: 0, max: 12 }),
        (recent, code, max) => {
          const next = recordRecentSubtitleLanguage(recent, code, max);

          expect(next.length).toBeLessThanOrEqual(max);
          expect(new Set(next).size).toBe(next.length);

          for (const entry of next) {
            expect(entry).toMatch(ISO_LANGUAGE_CODE);
          }

          expect(recordRecentSubtitleLanguage(next, code, max)).toStrictEqual(next);
        },
      ),
    );
  });
});

describe("personalizedSubtitleLanguagePills", () => {
  it("falls back to defaults and ends with All languages when query is blank", () => {
    expect(DEFAULT_SUBTITLE_PILL_LANGUAGES).toStrictEqual(["en", "es", "fr", "pt", "ja"]);

    const pills = personalizedSubtitleLanguagePills({ recent: [], query: "" });

    expect(pills.map((pill) => pill.code)).toStrictEqual(["en", "es", "fr", "pt", "ja", ""]);
    expect(pills.at(-1)).toStrictEqual({
      code: ALL_SUBTITLE_LANGUAGES_CODE,
      name: "All languages",
      nativeName: null,
    });
    expect(pills[0]).toStrictEqual({ code: "en", name: "English", nativeName: null });
    expect(pills[1]?.nativeName).toBe("español");
  });

  it("orders recent, then saved, then defaults, deduplicating and capping with All languages last", () => {
    const pills = personalizedSubtitleLanguagePills({
      recent: [" DE ", "ko", "de", "bad!"],
      saved: ["ES", "ko", "it"],
      query: "   ",
    });

    expect(pills.map((pill) => pill.code)).toStrictEqual(["de", "ko", "es", "it", "en", ""]);
  });

  it("keeps All languages reachable within custom caps", () => {
    expect(
      personalizedSubtitleLanguagePills({
        recent: ["de", "ko", "it", "nl", "pl", "ru"],
        query: "",
        limit: 4,
      }).map((pill) => pill.code),
    ).toStrictEqual(["de", "ko", "it", ""]);

    expect(
      personalizedSubtitleLanguagePills({ recent: ["en"], query: "", limit: 1 }).map(
        (pill) => pill.code,
      ),
    ).toStrictEqual([""]);

    expect(
      personalizedSubtitleLanguagePills({ recent: ["en"], query: "", limit: 0 }),
    ).toStrictEqual([]);
  });

  it("includes uncataloged valid ISO codes from recent or saved with upper-case fallback names", () => {
    const pills = personalizedSubtitleLanguagePills({
      recent: ["zz"],
      saved: ["fr-ca"],
      query: "",
      limit: 4,
    });

    expect(pills[0]).toStrictEqual({ code: "zz", name: "ZZ", nativeName: null });
    expect(pills[1]).toStrictEqual({ code: "fr-ca", name: "FR-CA", nativeName: null });
    expect(pills.at(-1)?.code).toBe("");
  });

  it("filters and ranks matches when query is non-empty, including All languages when matched", () => {
    const spanish = personalizedSubtitleLanguagePills({ recent: ["ja"], query: "es" });

    expect(spanish.length).toBeLessThanOrEqual(6);
    expect(spanish[0]?.code).toBe("es");
    expect(personalizedSubtitleLanguagePills({ recent: [], query: "all" })[0]?.code).toBe("");
    expect(personalizedSubtitleLanguagePills({ recent: [], query: "lang" })).toStrictEqual([
      { code: ALL_SUBTITLE_LANGUAGES_CODE, name: "All languages", nativeName: null },
    ]);

    const brazil = personalizedSubtitleLanguagePills({ recent: [], query: "pt-br", limit: 3 });

    expect(brazil[0]?.code).toBe("pt-br");
    expect(brazil.length).toBeLessThanOrEqual(3);
    expect(personalizedSubtitleLanguagePills({ recent: [], query: "klingon" })).toStrictEqual([]);
  });

  it("always honors the limit cap and uniqueness invariant for arbitrary inputs", () => {
    fc.assert(
      fc.property(
        fc.array(fc.string(), { maxLength: 10 }),
        fc.array(fc.string(), { maxLength: 10 }),
        fc.string({ maxLength: 20 }),
        fc.integer({ min: 0, max: 10 }),
        (recent, saved, query, limit) => {
          const pills = personalizedSubtitleLanguagePills({ recent, saved, query, limit });
          const codes = pills.map((pill) => pill.code);

          expect(pills.length).toBeLessThanOrEqual(limit);
          expect(new Set(codes).size).toBe(codes.length);

          if (query.trim() === "" && limit >= 1) {
            expect(pills.at(-1)?.code).toBe(ALL_SUBTITLE_LANGUAGES_CODE);
          }
        },
      ),
    );
  });
});
