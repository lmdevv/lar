/** A page the search index matched, with the sections of it that matched. */
export interface IndexedPage {
  readonly url: string;
  readonly title: string | undefined;
  readonly excerpt: string;
  readonly sections: ReadonlyArray<IndexedSection>;
}

/** A heading's part of a matched page. */
interface IndexedSection {
  readonly title: string;
  readonly url: string;
  readonly excerpt: string;
}

/** One row of the search list. */
export interface SearchRow {
  readonly title: string;
  /** The page the row's section belongs to; undefined when the row is the page itself. */
  readonly detail: string | undefined;
  readonly href: string;
  /** The matched text as the index marks it: escaped HTML with `<mark>` around each hit. */
  readonly excerpt: string;
}

/** A run of excerpt text, `marked` where it matched the query. */
export interface ExcerptPart {
  readonly text: string;
  readonly marked: boolean;
}

const SECTIONS_PER_PAGE = 3;

/** The anchor Starlight gives a page's title, which the index puts on a page's opening section. */
const TITLE_ANCHOR = /#_top$/u;

/**
 * The rows for `pages`, best page first: up to three sections of each, and at most `limit` in
 * all. A page that matched outside every section gives one row of its own, and a page's opening
 * section links to the page itself.
 */
export const rowsOf = (
  pages: ReadonlyArray<IndexedPage>,
  limit: number,
): ReadonlyArray<SearchRow> =>
  pages
    .flatMap((page) => {
      const pageTitle = page.title ?? page.url;

      const sections =
        page.sections.length === 0
          ? [{ title: pageTitle, url: page.url, excerpt: page.excerpt }]
          : page.sections.slice(0, SECTIONS_PER_PAGE);

      return sections.map((section) => ({
        title: section.title,
        detail: section.title === pageTitle ? undefined : pageTitle,
        href: section.url.replace(TITLE_ANCHOR, ""),
        excerpt: section.excerpt,
      }));
    })
    .slice(0, limit);

const NAMED_ENTITIES = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
]);

const decodeEntities = (text: string): string =>
  text.replaceAll(/&(#x[\da-f]+|#\d+|[a-z]+);/giu, (entity, name: string) => {
    if (/^#x/iu.test(name)) return String.fromCodePoint(Number.parseInt(name.slice(2), 16));

    if (name.startsWith("#")) return String.fromCodePoint(Number.parseInt(name.slice(1), 10));

    return NAMED_ENTITIES.get(name.toLowerCase()) ?? entity;
  });

/**
 * An excerpt as plain text runs, so the list can draw it without reading it as HTML: the text
 * between `<mark>` tags is marked, entities are decoded, and any other tag is dropped.
 */
export const excerptParts = (excerpt: string): ReadonlyArray<ExcerptPart> =>
  excerpt
    .split(/<mark>(.*?)<\/mark>/su)
    .map((piece, index) => ({
      text: decodeEntities(piece.replaceAll(/<[^>]*>/gu, "")),
      marked: index % 2 === 1,
    }))
    .filter((part) => part.text !== "");

/** Whether `label` answers `query`: every word of the query is somewhere in it, in any case. */
export const labelMatches = (label: string, query: string): boolean => {
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
  const lowered = label.toLowerCase();

  return words.every((word) => lowered.includes(word));
};
