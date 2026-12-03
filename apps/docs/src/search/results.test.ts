import { describe, expect, it } from "vitest";

import { PagefindModule, searchIndexOf } from "./pagefind";
import { excerptParts, labelMatches, rowsOf } from "./results";

const quickStart = {
  url: "/quick-start/",
  meta: { title: "Quick start" },
  excerpt: "Lar on this <mark>machine</mark>",
  sub_results: [
    { title: "Quick start", url: "/quick-start/", excerpt: "Lar on this <mark>machine</mark>" },
    { title: "Next", url: "/quick-start/#next", excerpt: "only on this <mark>machine</mark>" },
  ],
};

const pagefindWith = (pages: ReadonlyArray<unknown>) => ({
  search: (query: string) =>
    Promise.resolve({
      results:
        query === "nothing" ? [] : pages.map((page) => ({ data: () => Promise.resolve(page) })),
    }),
});

const indexOver = (pages: ReadonlyArray<unknown>) =>
  searchIndexOf(PagefindModule.parse(pagefindWith(pages)));

describe("the Pagefind module", () => {
  it("is nothing without a search function", () => {
    expect(PagefindModule.safeParse(undefined).success).toBe(false);
    expect(PagefindModule.safeParse({ search: "no" }).success).toBe(false);
  });

  it("returns each matched page with its sections, and leaves out what is not a page", async () => {
    const pages = await indexOver([quickStart, { excerpt: "no url" }, null]).search("machine", 5);

    expect(pages).toEqual([
      {
        url: "/quick-start/",
        title: "Quick start",
        excerpt: "Lar on this <mark>machine</mark>",
        sections: quickStart.sub_results,
      },
    ]);
  });

  it("reads a page without a title, an excerpt, or sections", async () => {
    expect(await indexOver([{ url: "/x/" }]).search("machine", 5)).toEqual([
      { url: "/x/", title: undefined, excerpt: "", sections: [] },
    ]);
  });

  it("loads no more pages than the limit", async () => {
    const index = indexOver([quickStart, quickStart, quickStart]);

    expect(await index.search("machine", 2)).toHaveLength(2);
    expect(await index.search("nothing", 2)).toEqual([]);
  });

  it("rejects when the answer is not a list of results", async () => {
    const index = searchIndexOf(
      PagefindModule.parse({ search: () => Promise.resolve("nonsense") }),
    );

    await expect(index.search("machine", 2)).rejects.toThrow();
  });
});

describe("rowsOf", () => {
  const page = {
    url: "/quick-start/",
    title: "Quick start",
    excerpt: "page",
    sections: [
      { title: "Quick start", url: "/quick-start/#_top", excerpt: "top" },
      { title: "No media yet", url: "/quick-start/#no-media-yet", excerpt: "demo" },
      { title: "Next", url: "/quick-start/#next", excerpt: "next" },
      { title: "Fourth", url: "/quick-start/#fourth", excerpt: "fourth" },
    ],
  };

  it("names the page beside a section, and links the opening section to the page itself", () => {
    expect(rowsOf([page], 8)).toEqual([
      { title: "Quick start", detail: undefined, href: "/quick-start/", excerpt: "top" },
      {
        title: "No media yet",
        detail: "Quick start",
        href: "/quick-start/#no-media-yet",
        excerpt: "demo",
      },
      { title: "Next", detail: "Quick start", href: "/quick-start/#next", excerpt: "next" },
    ]);
  });

  it("gives a page without sections one row, titled by its URL when it has no title", () => {
    expect(rowsOf([{ url: "/x/", title: undefined, excerpt: "body", sections: [] }], 8)).toEqual([
      { title: "/x/", detail: undefined, href: "/x/", excerpt: "body" },
    ]);
  });

  it("stops at the limit across pages", () => {
    expect(rowsOf([page, page], 4).map((row) => row.title)).toEqual([
      "Quick start",
      "No media yet",
      "Next",
      "Quick start",
    ]);
  });
});

describe("excerptParts", () => {
  it("marks the text between mark tags and decodes entities", () => {
    expect(
      excerptParts("cp .env &amp; <mark>docker</mark> compose &lt;up&gt; &#39;x&#x27;"),
    ).toEqual([
      { text: "cp .env & ", marked: false },
      { text: "docker", marked: true },
      { text: " compose <up> 'x'", marked: false },
    ]);
  });

  it("drops any other tag and keeps its text", () => {
    expect(excerptParts('<img src=x onerror="alert(1)">safe <b>bold</b>')).toEqual([
      { text: "safe bold", marked: false },
    ]);
  });

  it("decodes an escaped entity once", () => {
    expect(excerptParts("&amp;#39; &amp;lt;")).toEqual([{ text: "&#39; &lt;", marked: false }]);
  });

  it("keeps an entity it does not know as written", () => {
    expect(excerptParts("a &unknown; b")).toEqual([{ text: "a &unknown; b", marked: false }]);
  });
});

describe("labelMatches", () => {
  it("matches every word of the query in any order and case", () => {
    expect(labelMatches("Docker Compose", "compose DOCK")).toBe(true);
    expect(labelMatches("Docker Compose", "docker nix")).toBe(false);
    expect(labelMatches("NixOS", "  ")).toBe(true);
  });
});
