import { Predicate } from "effect";

import type { IndexedPage } from "./results";

/** The site's search index, built into the site by Pagefind. */
export interface SearchIndex {
  /** The pages matching `query`, best first, at most `limit`. */
  readonly search: (query: string, limit: number) => Promise<ReadonlyArray<IndexedPage>>;
}

/** A loaded Pagefind module, with what its functions return already read. */
export interface PagefindModule {
  /**
   * The results for `query`, best first, each a function that loads its page and rejects when
   * what loads is not a page. Rejects when Pagefind does or its answer is not a list of results.
   */
  readonly search: (query: string) => Promise<ReadonlyArray<() => Promise<IndexedPage>>>;
}

/** What an import of the index's address gives, before its exports are read. */
interface ServedModule {
  readonly search?: unknown;
}

/** What `search` resolves with, before it is read. */
interface ServedAnswer {
  readonly results?: unknown;
}

/** What a result's `data` resolves with, before it is read. */
interface ServedPage {
  readonly url?: unknown;
}

interface PagefindResult {
  readonly data: () => Promise<ServedPage>;
}

/** A page as Pagefind writes it. */
interface PagefindPage {
  readonly url: string;
  readonly excerpt?: string | undefined;
  readonly meta?: { readonly title?: string | undefined } | undefined;
  readonly sub_results?: IndexedPage["sections"] | undefined;
}

/** Pagefind's exports as the site calls them. What they resolve with is read when it arrives. */
interface PagefindExports {
  readonly search: (query: string) => Promise<ServedAnswer>;
}

const isPagefindExports = (served: ServedModule | null | undefined): served is PagefindExports =>
  Predicate.isObject(served) && Predicate.isFunction(served.search);

const isResult = (served: unknown): served is PagefindResult =>
  Predicate.isObject(served) && Predicate.isFunction(served["data"]);

const isAnswer = (served: unknown): served is { readonly results: ReadonlyArray<PagefindResult> } =>
  Predicate.isObject(served) &&
  Array.isArray(served["results"]) &&
  served["results"].every(isResult);

const isOptionalString = (served: unknown): served is string | undefined =>
  Predicate.isUndefined(served) || Predicate.isString(served);

const isSection = (served: unknown): served is IndexedPage["sections"][number] =>
  Predicate.isObject(served) &&
  Predicate.isString(served["title"]) &&
  Predicate.isString(served["url"]) &&
  Predicate.isString(served["excerpt"]);

const isPage = (served: unknown): served is PagefindPage => {
  if (!Predicate.isObject(served)) return false;

  const { url, excerpt, meta = {}, sub_results: sections = [] } = served;

  return (
    Predicate.isString(url) &&
    isOptionalString(excerpt) &&
    Predicate.isObject(meta) &&
    isOptionalString(meta["title"]) &&
    Array.isArray(sections) &&
    sections.every(isSection)
  );
};

const loadPage = async (result: PagefindResult): Promise<IndexedPage> => {
  const page = await result.data();

  if (!isPage(page)) throw new Error("Pagefind: a result's data is not a page");

  return {
    url: page.url,
    title: page.meta?.title,
    excerpt: page.excerpt ?? "",
    sections: (page.sub_results ?? []).map(({ title, url, excerpt }) => ({ title, url, excerpt })),
  };
};

/**
 * Pagefind's module as the built site serves it, or undefined for anything else at that address,
 * such as a page the dev server answers with, which has no `search` function.
 */
export const parsePagefindModule = (
  served: ServedModule | null | undefined,
): PagefindModule | undefined => {
  if (!isPagefindExports(served)) return undefined;

  const { search } = served;

  return {
    search: async (query) => {
      const answer = await search(query);

      if (!isAnswer(answer)) throw new Error("Pagefind: the answer is not a list of results");

      return answer.results.map((result) => () => loadPage(result));
    },
  };
};

/** The index a loaded Pagefind module gives. A result whose page does not load is left out. */
export const searchIndexOf = (pagefind: PagefindModule): SearchIndex => ({
  search: async (query, limit) => {
    const results = await pagefind.search(query);

    const pages = await Promise.all(
      results.slice(0, limit).map((load) => load().catch(() => undefined)),
    );

    return pages.filter((page) => page !== undefined);
  },
});
