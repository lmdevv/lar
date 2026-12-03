import { z } from "astro/zod";

import type { IndexedPage } from "./results";

/** The site's search index, built into the site by Pagefind. */
export interface SearchIndex {
  /** The pages matching `query`, best first, at most `limit`. */
  readonly search: (query: string, limit: number) => Promise<ReadonlyArray<IndexedPage>>;
}

const Section = z.object({ title: z.string(), url: z.string(), excerpt: z.string() });

const Page = z
  .object({
    url: z.string(),
    excerpt: z.string().default(""),
    meta: z.object({ title: z.string().optional() }).default({}),
    sub_results: z.array(Section).default([]),
  })
  .transform((page): IndexedPage => ({
    url: page.url,
    title: page.meta.title,
    excerpt: page.excerpt,
    sections: page.sub_results,
  }));

/** One result: `data` loads its page, and rejects when what loads is not a page. */
const Result = z.object({ data: z.function({ input: [], output: z.promise(Page) }) });

const Answer = z.object({ results: z.array(Result) });

/**
 * Pagefind's module as the built site serves it. Anything else at that address, such as a page
 * the dev server answers with, has no `search` function and does not parse. A `search` rejects
 * when Pagefind does or when its answer is not a list of results.
 */
export const PagefindModule = z.object({
  search: z.function({ input: [z.string()], output: z.promise(Answer) }),
});

/** A loaded Pagefind module, with what its functions return already read. */
export type PagefindModule = z.infer<typeof PagefindModule>;

/** The index a loaded Pagefind module gives. A result whose page does not load is left out. */
export const searchIndexOf = (pagefind: PagefindModule): SearchIndex => ({
  search: async (query, limit) => {
    const { results } = await pagefind.search(query);

    const pages = await Promise.all(
      results.slice(0, limit).map((result) =>
        result.data().then(
          (page) => [page],
          () => [],
        ),
      ),
    );

    return pages.flat();
  },
});
