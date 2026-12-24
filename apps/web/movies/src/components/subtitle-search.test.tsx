import type { SubtitleSearchState } from "@lar-media/sdk/react";
import { Children, isValidElement } from "react";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import {
  SubtitleSearchSurface,
  SubtitleSearchView,
  subtitleSearchSubmitCode,
} from "./subtitle-search-view";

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
  error: null,
  canEdit: true,
  empty: false,
  searched: false,
  searchedLanguage: null,
  savedRows: [],
  resultRows: [],
  rows: [],
};

interface ElementProps {
  readonly children?: ReactNode;
  readonly "aria-label"?: string;
  readonly onClick?: () => void;
  readonly onSubmit?: (event: { readonly preventDefault: () => void }) => void;
}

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

const findElements = (
  node: ReactNode,
  predicate: (element: ReactElement<ElementProps>) => boolean,
): Array<ReactElement<ElementProps>> => {
  const results: Array<ReactElement<ElementProps>> = [];

  for (const child of Children.toArray(node)) {
    if (!isValidElement<ElementProps>(child)) continue;

    if (predicate(child)) results.push(child);

    results.push(...findElements(child.props.children, predicate));
  }

  return results;
};

describe("subtitleSearchSubmitCode", () => {
  it("submits all languages when blank, first matching pill when filtered, or raw query otherwise", () => {
    expect(subtitleSearchSubmitCode("", [{ code: "en", name: "English", nativeName: null }])).toBe(
      "",
    );
    expect(
      subtitleSearchSubmitCode("español", [{ code: "es", name: "Spanish", nativeName: "español" }]),
    ).toBe("es");
    expect(subtitleSearchSubmitCode("zz", [])).toBe("zz");
  });
});

describe("SubtitleSearchView", () => {
  it("renders the Spotlight command bar without maxLength, popover combobox, or auto-search on mount", () => {
    const search = vi.fn(done);

    const html = renderView({ search }, { contextLabel: "S1·E1 Earthfall", onClose: noop });

    expect(search).not.toHaveBeenCalled();
    expect(html).toContain('aria-label="Language"');
    expect(html).toContain('placeholder="Type a language (English, Español, 日本語)…"');
    expect(html).toContain("S1·E1 Earthfall");
    expect(html).toContain('aria-label="Close"');
    expect(html).not.toContain('role="combobox"');
    expect(html).not.toContain("maxLength");
    expect(html).not.toContain("maxlength");
    expect(html).not.toContain("OpenSubtitles");
    expect(html).not.toContain("Pick a language above");
    expect(html).not.toContain("min-h-56");
    expect(html).not.toContain("border-b border-hairline");
    expect(html).toContain("No subtitles saved yet");
    expect(html).toContain("Click any row to add");
  });

  it("orders personalized pills from recentLanguages and savedRows before defaults", () => {
    const saved = {
      id: "sub-it",
      providerId: 303,
      language: "it",
      title: "Episode.Italian.srt",
      hearingImpaired: false,
    } as const;

    const html = renderView({
      recentLanguages: ["ja", "de"],
      savedRows: [saved],
      rows: [saved],
    });

    const japanese = html.indexOf(">Japanese</button>");
    const german = html.indexOf(">German</button>");
    const italian = html.indexOf(">Italian</button>");
    const english = html.indexOf(">English</button>");
    const all = html.indexOf(">All languages</button>");

    expect(japanese).toBeGreaterThan(-1);
    expect(german).toBeGreaterThan(japanese);
    expect(italian).toBeGreaterThan(german);
    expect(english).toBeGreaterThan(italian);
    expect(all).toBeGreaterThan(english);
  });

  it("live-morphs pills with native names while typing and triggers explicit searches on pill click or Enter", () => {
    const search = vi.fn(done);
    const onQueryChange = vi.fn();

    const tree = SubtitleSearchSurface({
      state: { ...baseState, search },
      query: "español",
      onQueryChange,
      onClear: noop,
    });

    const html = renderToStaticMarkup(tree);

    expect(html).toContain("Spanish · español");

    const spanishPill = findElements(
      tree,
      (element) =>
        element.type === "button" && renderToStaticMarkup(element).includes("Spanish · español"),
    )[0];

    expect(spanishPill).toBeDefined();
    spanishPill?.props.onClick?.();
    expect(search).toHaveBeenLastCalledWith("es");
    expect(onQueryChange).toHaveBeenCalledWith("Spanish");

    const form = findElements(tree, (element) => element.type === "form")[0];

    expect(form).toBeDefined();
    form?.props.onSubmit?.({ preventDefault: noop });
    expect(search).toHaveBeenCalledTimes(2);
    expect(search).toHaveBeenLastCalledWith("es");
  });

  it("shows searching status, friendly errors, and calm empty states", () => {
    const searching = renderView({ busy: true, pending: { kind: "search" } });

    expect(searching).toContain('role="status"');
    expect(searching).toContain("Searching subtitles…");
    expect(searching).not.toContain("Pick a language above");

    const errored = renderView({
      error: "Choose a language from the list, or leave blank for all languages.",
    });

    expect(errored).toContain('role="alert"');
    expect(errored).toContain("Choose a language from the list, or leave blank for all languages.");

    const empty = renderView({ searched: true, empty: true });

    expect(empty).toContain('role="status"');
    expect(empty).toContain("No matching subtitles found. Try another language or All languages.");
  });

  it("renders command-row matches and removable saved chips with editor actions", () => {
    const download = vi.fn(done);
    const remove = vi.fn(done);

    const saved = {
      id: "sub-1",
      providerId: 101,
      language: "en",
      title: "Movie.2024.1080p.English.srt",
      hearingImpaired: true,
    } as const;

    const match = {
      providerId: 202,
      language: "es",
      title: "Movie.2024.1080p.Spanish.srt",
      hearingImpaired: true,
    } as const;

    const tree = SubtitleSearchSurface({
      state: {
        ...baseState,
        download,
        remove,
        searched: true,
        searchedLanguage: "es",
        savedRows: [saved],
        resultRows: [match],
        rows: [saved, { ...match, id: null }],
      },
      query: "",
      onQueryChange: noop,
      onClear: noop,
    });

    const html = renderToStaticMarkup(tree);

    expect(html).toContain("On file");
    expect(html).toContain("English (SDH)");
    expect(html).toContain('aria-label="Remove Movie.2024.1080p.English.srt"');
    expect(html).toContain("Movie.2024.1080p.Spanish.srt");
    expect(html).toContain("Spanish");
    expect(html).toContain("SDH");
    expect(html).toContain("Add</span>");
    expect(html).toContain("Click any row to add");
    expect(html).toContain("overflow-y-auto overscroll-contain");

    const matchRow = findElements(
      tree,
      (element) =>
        element.type === "button" &&
        renderToStaticMarkup(element).includes("Movie.2024.1080p.Spanish.srt"),
    )[0];

    matchRow?.props.onClick?.();
    expect(download).toHaveBeenCalledWith(202);

    const removeButton = findElements(
      tree,
      (element) =>
        element.type === "button" &&
        element.props["aria-label"] === "Remove Movie.2024.1080p.English.srt",
    )[0];

    removeButton?.props.onClick?.();
    expect(remove).toHaveBeenCalledWith("sub-1");

    const adding = renderView({
      busy: true,
      pending: { kind: "download", providerId: 202 },
      searched: true,
      resultRows: [match],
      rows: [{ ...match, id: null }],
    });

    expect(adding).toContain("Adding…");

    const removing = renderView({
      busy: true,
      pending: { kind: "remove", id: "sub-1" },
      savedRows: [saved],
      rows: [saved],
    });

    expect(removing).toContain("Removing…");

    const readOnly = renderView({
      canEdit: false,
      searched: true,
      savedRows: [saved],
      resultRows: [match],
      rows: [saved, { ...match, id: null }],
    });

    expect(readOnly).not.toContain('aria-label="Remove ');
    expect(readOnly).not.toContain("Add</span>");
    expect(readOnly).not.toContain("Click any row to add");
  });

  it("tightens row spacing in compact player mode", () => {
    const match = {
      providerId: 202,
      language: "fr",
      title: "Episode.French.srt",
      hearingImpaired: false,
    } as const;

    const compactHtml = renderView(
      { searched: true, resultRows: [match], rows: [{ ...match, id: null }] },
      { compact: true },
    );

    expect(compactHtml).toContain("px-2 py-2");
    expect(compactHtml).toContain("French");
  });
});
