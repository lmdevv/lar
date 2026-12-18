import { describe, expect, it } from "vitest";

import { isLanguage, preferredAudioStreamIndex, preferredSubtitleTrack } from "./preferred-tracks";

const audio = [
  { index: 1, language: "eng", title: null, default: true },
  { index: 2, language: "eng", title: "Audio Description", default: false },
  { index: 3, language: "spa", title: "Spanish AD", default: true },
  { index: 4, language: "spa", title: null, default: false },
  { index: 5, language: "fre", title: "French 5.1", default: false },
];

const subtitles = [
  { id: "e5", language: "eng", forced: true, hearingImpaired: false, kind: "text", url: "/e5.vtt" },
  { id: "e6", language: "eng", forced: false, hearingImpaired: true, kind: "text", url: "/e6.vtt" },
  { id: "e7", language: "eng", forced: false, hearingImpaired: false, kind: "bitmap" },
  {
    id: "e8",
    language: "eng",
    forced: false,
    hearingImpaired: false,
    kind: "text",
    url: "/e8.vtt",
  },
  { id: "e9", language: "spa", forced: false, hearingImpaired: false, kind: "bitmap" },
  { id: "e10", language: "jpn", forced: false, hearingImpaired: false, kind: "text" },
] as const;

describe("isLanguage", () => {
  it("matches ISO 639-1, ISO 639-2 bibliographic/terminology, regional, and legacy tags", () => {
    expect(isLanguage("eng", "en")).toBe(true);
    expect(isLanguage("en-US", "en")).toBe(true);
    expect(isLanguage("fre", "fr")).toBe(true);
    expect(isLanguage("fra", "fr")).toBe(true);
    expect(isLanguage("nob", "no")).toBe(true);
    expect(isLanguage("iw", "he")).toBe(true);
    expect(isLanguage("in", "id")).toBe(true);
    expect(isLanguage("und", "en")).toBe(false);
    expect(isLanguage(null, "en")).toBe(false);
    expect(isLanguage(undefined, "en")).toBe(false);
  });
});

describe("preferredAudioStreamIndex", () => {
  it("keeps the stream default when no audio language is preferred", () => {
    expect(preferredAudioStreamIndex(null, audio)).toBeNull();
  });

  it("picks the matching language and prefers non-AD tracks over audio description", () => {
    expect(preferredAudioStreamIndex("en", audio)).toBe(1);
    expect(preferredAudioStreamIndex("es", audio)).toBe(4);
    expect(preferredAudioStreamIndex("fr", audio)).toBe(5);
    expect(preferredAudioStreamIndex("ja", audio)).toBeNull();
  });

  it("does not mistake ordinary words containing ad for audio description", () => {
    const tracks = [
      { index: 1, language: "eng", title: "Ad-free mix", default: false },
      { index: 2, language: "eng", title: "English AD", default: true },
    ];

    expect(preferredAudioStreamIndex("en", tracks)).toBe(1);
  });
});

describe("preferredSubtitleTrack", () => {
  it("keeps subtitles off when no subtitle language is preferred", () => {
    expect(preferredSubtitleTrack(null, subtitles)).toBeNull();
  });

  it("ignores forced tracks and prefers non-SDH text tracks over bitmap and SDH tracks", () => {
    expect(preferredSubtitleTrack("en", subtitles)).toStrictEqual({ id: "e8", kind: "text" });
    expect(preferredSubtitleTrack("es", subtitles)).toStrictEqual({ id: "e9", kind: "bitmap" });
    expect(preferredSubtitleTrack("ja", subtitles)).toBeNull();
    expect(preferredSubtitleTrack("fr", subtitles)).toBeNull();
  });

  it("falls back to SDH when no non-SDH track exists in the preferred language", () => {
    const sdhOnly = subtitles.filter((track) => track.id === "e5" || track.id === "e6");

    expect(preferredSubtitleTrack("en", sdhOnly)).toStrictEqual({ id: "e6", kind: "text" });
  });
});
