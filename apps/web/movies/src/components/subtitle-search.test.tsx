import { resolveSubtitleLanguage } from "@lar-media/sdk/react";
import type { SubtitleSearchState } from "@lar-media/sdk/react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { SubtitleSearchView } from "./subtitle-search-view";

const noop = () => undefined;

const done = () => Promise.resolve();

const baseState: SubtitleSearchState = {
  language: "",
  setLanguage: noop,
  recentLanguages: [],
  busy: false,
  pending: null,
  search: done,
  download: done,
  remove: done,
  setTiming: done,
  error: null,
  canEdit: true,
  empty: false,
  searched: false,
  searchedLanguage: null,
  savedRows: [],
  resultRows: [],
  rows: [],
};

const renderView = (
  overrides: Partial<SubtitleSearchState> = {},
  options: {
    readonly compact?: boolean;
    readonly contextLabel?: string;
    readonly onClose?: () => void;
  } = {},
): string =>
  renderToStaticMarkup(
    <SubtitleSearchView
      state={{ ...baseState, ...overrides }}
      compact={options.compact}
      contextLabel={options.contextLabel}
      onClose={options.onClose}
    />,
  );

const MADE_FOR_FILE = "Made for this file";

/** A saved subtitle's row, timed as `state`. */
const shown = (
  state: "pending" | "synced" | "original" | "fits" | "unproven" | null,
  canEdit = true,
) =>
  renderView({
    canEdit,
    savedRows: [
      {
        id: "d1",
        providerId: 7,
        language: "en",
        title: "A.srt",
        hearingImpaired: false,
        timing: state === null ? null : { state, evidence: null, map: [] },
      },
    ],
  });

describe("SubtitleSearchView", () => {
  it("renders the command bar without auto-searching on mount", () => {
    const search = vi.fn(done);
    const html = renderView({ search }, { contextLabel: "S1·E1 Earthfall", onClose: noop });

    expect(search).not.toHaveBeenCalled();
    expect(html).toContain('aria-label="Language"');
    expect(html).toContain("S1·E1 Earthfall");
    expect(html).toContain('aria-label="Close"');
    expect(html).not.toContain('role="combobox"');
    expect(html).not.toContain("maxlength");
    expect(html).toContain("No subtitles saved yet");
    expect(html).toContain("Click any row to add");
  });

  it("orders personalized pills from recentLanguages and savedRows before defaults", () => {
    const saved = {
      id: "sub-it",
      providerId: 303,
      timing: null,
      language: "it",
      title: "Episode.Italian.srt",
      hearingImpaired: false,
    } as const;

    const html = renderView({
      recentLanguages: ["ja", "de"],
      savedRows: [saved],
      rows: [saved],
    });

    const order = ["Japanese", "German", "Italian", "English", "All languages"].map((label) =>
      html.indexOf(`>${label}</button>`),
    );

    expect(order[0]).toBeGreaterThan(-1);
    expect(order).toEqual(order.toSorted((a, b) => a - b));
  });

  it("shows native-name pills and Clear when initialized with a language, and resolves exact ISO codes", () => {
    const html = renderView({ language: "es" });

    expect(html).toContain('value="Spanish"');
    expect(html).toContain('aria-label="Clear language"');
    expect(html).toContain("Spanish · español");

    for (const code of ["ta", "ur", "pa", "sw"]) {
      expect(resolveSubtitleLanguage(code)).toEqual({ ok: true, code });
    }

    expect(resolveSubtitleLanguage("español")).toEqual({ ok: true, code: "es" });
    expect(resolveSubtitleLanguage("")).toEqual({ ok: true, code: "" });
    expect(resolveSubtitleLanguage("not-a-language")).toHaveProperty("ok", false);
  });

  it("shows searching status, friendly errors, and empty states", () => {
    const searching = renderView({ busy: true, pending: { kind: "search" } });

    expect(searching).toContain('role="status"');
    expect(searching).toContain("Searching subtitles…");

    const errored = renderView({
      error: "Choose a language from the list, or leave blank for all languages.",
    });

    expect(errored).toContain('role="alert"');
    expect(errored).toContain("Choose a language from the list, or leave blank for all languages.");

    const empty = renderView({ searched: true, empty: true });

    expect(empty).toContain('role="status"');
    expect(empty).toContain("No matching subtitles found. Try another language or All languages.");

    const allSaved = renderView({ searched: true, empty: false, resultRows: [] });

    expect(allSaved).toContain("All matching subtitles are already on file.");
  });

  it("renders matches, saved chips, pending actions, read-only mode, and compact layout", () => {
    const saved = {
      id: "sub-1",
      providerId: 101,
      language: "en",
      title: "Movie.2024.1080p.English.srt",
      hearingImpaired: true,
      timing: null,
    } as const;

    const match = {
      providerId: 202,
      language: "es",
      title: "Movie.2024.1080p.Spanish.srt",
      hearingImpaired: true,
    } as const;

    const html = renderView({
      searched: true,
      searchedLanguage: "es",
      savedRows: [saved],
      resultRows: [match],
      rows: [saved, { ...match, id: null }],
    });

    expect(html).toContain("On file");
    expect(html).toContain("English (SDH)");
    expect(html).toContain('aria-label="Remove Movie.2024.1080p.English.srt"');
    expect(html).toContain("Movie.2024.1080p.Spanish.srt");
    expect(html).toContain("SDH");
    expect(html).toContain("Add</span>");

    expect(
      renderView({
        busy: true,
        pending: { kind: "download", providerId: 202 },
        searched: true,
        resultRows: [match],
      }),
    ).toContain("Adding…");

    expect(
      renderView({
        busy: true,
        pending: { kind: "remove", id: "sub-1" },
        savedRows: [saved],
      }),
    ).toContain("Removing…");

    const readOnly = renderView({
      canEdit: false,
      searched: true,
      savedRows: [saved],
      resultRows: [match],
    });

    expect(readOnly).not.toContain('aria-label="Remove ');
    expect(readOnly).not.toContain("Add</span>");
    expect(readOnly).not.toContain("Click any row to add");

    const compact = renderView({ searched: true, resultRows: [match] }, { compact: true });

    expect(compact).toContain("Movie.2024.1080p.Spanish.srt");
    expect(compact).toContain("Spanish");
  });

  it("marks a match made for this very file", () => {
    const match = { providerId: 7, language: "en", title: "A.srt", hearingImpaired: false };

    expect(renderView({ searched: true, resultRows: [match] })).not.toContain(MADE_FOR_FILE);
    expect(renderView({ searched: true, resultRows: [{ ...match, exact: true }] })).toContain(
      MADE_FOR_FILE,
    );
  });

  it("shows how a saved subtitle is timed, and the switch to an editor", () => {
    expect(shown("pending")).toContain('aria-label="Syncing A.srt"');
    expect(shown("synced")).toMatch(/aria-label="Synced timing for A.srt" aria-pressed="true"/u);
    expect(shown("original")).toMatch(/aria-label="Synced timing for A.srt" aria-pressed="false"/u);
    expect(shown("unproven")).toContain('title="No sync found. Try again"');
    expect(shown(null)).toContain('aria-label="Sync A.srt"');
    expect(shown("fits")).not.toMatch(/Sync/u);
    expect(shown("synced", false)).not.toMatch(/Sync/u);
    expect(shown(null, false)).not.toMatch(/Sync/u);
  });
});
