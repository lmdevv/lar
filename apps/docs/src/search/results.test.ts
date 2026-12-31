import { describe, expect, it } from "vitest";

import { parsePagefindModule, searchIndexOf } from "./pagefind";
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

/** A Pagefind module as the site serves one, answering `results` to every query but "nothing". */
const pagefindWith = (results: ReadonlyArray<unknown>) => ({
  search: (query: string) => Promise.resolve({ results: query === "nothing" ? [] : results }),
});

const resultOf = <Page>(page: Page) => ({ data: () => Promise.resolve(page) });

const indexIn = (served: Parameters<typeof parsePagefindModule>[0]) => {
  const pagefind = parsePagefindModule(served);

  if (pagefind === undefined) throw new Error("not a Pagefind module");

  return searchIndexOf(pagefind);
};

const indexOver = (pages: ReadonlyArray<unknown>) => indexIn(pagefindWith(pages.map(resultOf)));

describe("parsePagefindModule", () => {
  it.each([
    ["nothing", undefined],
    ["null", null],
    ["a list", Object.assign([], pagefindWith([]))],
    ["a module without search", {}],
    ["a search that is not a function", { search: "no" }],
  ])("is nothing for %s", (_, served) => {
    expect(parsePagefindModule(served)).toBeUndefined();
  });
});

describe("searchIndexOf", () => {
  it("returns each matched page with its sections", async () => {
    expect(await indexOver([quickStart]).search("machine", 5)).toEqual([
      {
        url: "/quick-start/",
        title: "Quick start",
        excerpt: "Lar on this <mark>machine</mark>",
        sections: quickStart.sub_results,
      },
    ]);
  });

  it("keeps only the fields it reads", async () => {
    const page = {
      url: "/x/",
      word_count: 9,
      meta: { title: "X", image: "/x.png" },
      sub_results: [{ title: "Next", url: "/x/#next", excerpt: "next", anchor: { id: "next" } }],
    };

    expect(await indexOver([page]).search("machine", 5)).toEqual([
      {
        url: "/x/",
        title: "X",
        excerpt: "",
        sections: [{ title: "Next", url: "/x/#next", excerpt: "next" }],
      },
    ]);
  });

  it("reads a page without a title, an excerpt, or sections", async () => {
    const bare = { url: "/x/", title: undefined, excerpt: "", sections: [] };

    expect(
      await indexOver([{ url: "/x/" }, { url: "/x/", meta: {} }]).search("machine", 5),
    ).toEqual([bare, bare]);
  });

  it.each([
    ["is null", null],
    ["is a list", [quickStart]],
    ["has no url", { excerpt: "no url" }],
    ["has a url that is not text", { ...quickStart, url: 1 }],
    ["has an excerpt that is not text", { ...quickStart, excerpt: null }],
    ["has meta that is not a record", { ...quickStart, meta: "Quick start" }],
    ["has null meta", { ...quickStart, meta: null }],
    ["has a list for meta", { ...quickStart, meta: ["Quick start"] }],
    ["has a title that is not text", { ...quickStart, meta: { title: 1 } }],
    ["has sections that are not a list", { ...quickStart, sub_results: { title: "Next" } }],
    ["has a null section", { ...quickStart, sub_results: [null] }],
    [
      "has one section without an excerpt",
      { ...quickStart, sub_results: [...quickStart.sub_results, { title: "Next", url: "/x/" }] },
    ],
  ])("leaves out a page that %s", async (_, page) => {
    const found = await indexOver([page, quickStart]).search("machine", 5);

    expect(found.map(({ url }) => url)).toEqual(["/quick-start/"]);
  });

  it("leaves out a page that does not load", async () => {
    const index = indexIn(
      pagefindWith([
        { data: () => Promise.reject(new Error("offline")) },
        {
          data: () => {
            throw new Error("offline");
          },
        },
        resultOf(quickStart),
      ]),
    );

    expect(await index.search("machine", 5)).toHaveLength(1);
  });

  it("loads no more pages than the limit", async () => {
    let loaded = 0;

    const counted = {
      data: () => {
        loaded += 1;

        return Promise.resolve(quickStart);
      },
    };

    const index = indexIn(pagefindWith([counted, counted, counted]));

    expect(await index.search("machine", 2)).toHaveLength(2);
    expect(loaded).toBe(2);
    expect(await index.search("nothing", 2)).toEqual([]);
  });

  it.each([
    ["text", "nonsense"],
    ["null", null],
    ["results that are not a list", { results: "nonsense" }],
    ["a result without data", { results: [resultOf(quickStart), {}] }],
    ["a result whose data is not a function", { results: [{ data: quickStart }] }],
  ])("rejects when the answer is %s", async (_, answer) => {
    const index = indexIn({ search: () => Promise.resolve(answer) });

    await expect(index.search("machine", 2)).rejects.toThrow("not a list of results");
  });

  it("rejects when Pagefind does", async () => {
    const index = indexIn({ search: () => Promise.reject(new Error("no index")) });

    await expect(index.search("machine", 2)).rejects.toThrow("no index");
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
